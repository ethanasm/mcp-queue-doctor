import { afterEach, describe, expect, it } from 'vitest';

import { loadConfig } from '../src/config.js';
import { currentSignal } from '../src/db/cancellation.js';
import { createLogger } from '../src/logger.js';
import { NullLogProvider } from '../src/logs/types.js';
import type { QueueAdapter } from '../src/queue/types.js';
import { buildServer } from '../src/server.js';
import { TaskStore, toWireTask } from '../src/tasks/store.js';
import { NOW, queueConfig, queueSummary, schemaProbe } from './fixtures.js';
import {
  callTool,
  cancelTask,
  connect,
  getTask,
  isTaskHandle,
  isWireCallToolResult,
  pollUntilSettled,
  updateTask,
  type ConnectedClient,
  type Era,
  type ServerFactory,
} from './support/mcp.js';

/**
 * `diagnose` as a Task under `io.modelcontextprotocol/tasks`.
 *
 * Two halves: the store's lifecycle rules in isolation, then the whole
 * extension through a real client/server exchange (in memory, but through the
 * same `serveStdio` era gate production uses), including the fallback every
 * client that has not opted in depends on.
 */

// ---------------------------------------------------------------------------
// TaskStore
// ---------------------------------------------------------------------------

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function sequentialIds() {
  let n = 0;
  return () => `task-${++n}`;
}

describe('TaskStore', () => {
  it('creates working tasks with the advertised ttl and poll interval', () => {
    const time = clock();
    const store = new TaskStore({ now: time.now, createId: sequentialIds(), ttlMs: 5000, pollIntervalMs: 250 });
    const record = store.create('Running diagnose.');
    expect(record).toBeDefined();
    expect(toWireTask(record!)).toEqual({
      taskId: 'task-1',
      status: 'working',
      statusMessage: 'Running diagnose.',
      createdAt: new Date(1_000_000).toISOString(),
      lastUpdatedAt: new Date(1_000_000).toISOString(),
      ttlMs: 5000,
      pollIntervalMs: 250,
    });
  });

  it('uses unguessable ids by default', () => {
    const store = new TaskStore();
    const a = store.create('a')!.taskId;
    const b = store.create('b')!.taskId;
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });

  it('completes with the result and stamps lastUpdatedAt', () => {
    const time = clock();
    const store = new TaskStore({ now: time.now, createId: sequentialIds() });
    store.create('working');
    time.advance(1500);
    store.complete('task-1', { content: [] }, 'done');
    const wire = toWireTask(store.get('task-1')!);
    expect(wire).toMatchObject({ status: 'completed', result: { content: [] }, statusMessage: 'done' });
    expect(wire.lastUpdatedAt).toBe(new Date(1_001_500).toISOString());
  });

  it('records a JSON-RPC error on failure', () => {
    const store = new TaskStore({ createId: sequentialIds() });
    store.create('working');
    store.fail('task-1', { code: -32603, message: 'boom' }, 'failed');
    expect(toWireTask(store.get('task-1')!)).toMatchObject({
      status: 'failed',
      error: { code: -32603, message: 'boom' },
    });
  });

  it('cancels a running task and aborts its signal', () => {
    const store = new TaskStore({ createId: sequentialIds() });
    const record = store.create('working')!;
    store.cancel('task-1');
    expect(record.status).toBe('cancelled');
    expect(record.controller.signal.aborted).toBe(true);
  });

  it('keeps the first terminal outcome: late completions and late cancels are ignored', () => {
    const store = new TaskStore({ createId: sequentialIds() });
    store.create('one');
    store.cancel('task-1');
    store.complete('task-1', { content: [] }, 'too late');
    expect(store.get('task-1')!.status).toBe('cancelled');

    store.create('two');
    store.complete('task-2', { content: [] }, 'done');
    store.cancel('task-2');
    expect(store.get('task-2')!.status).toBe('completed');
  });

  it('forgets a task once its ttl elapses, aborting it if still running', () => {
    const time = clock();
    const store = new TaskStore({ now: time.now, createId: sequentialIds(), ttlMs: 1000 });
    const record = store.create('working')!;
    time.advance(999);
    expect(store.get('task-1')).toBeDefined();
    time.advance(1);
    expect(store.get('task-1')).toBeUndefined();
    expect(record.controller.signal.aborted).toBe(true);
  });

  it('evicts the oldest finished task at capacity', () => {
    const store = new TaskStore({ createId: sequentialIds(), maxTasks: 2 });
    store.create('one');
    store.create('two');
    store.complete('task-2', { content: [] }, 'done');
    store.complete('task-1', { content: [] }, 'done');
    expect(store.create('three')?.taskId).toBe('task-3');
    expect(store.get('task-1')).toBeUndefined();
    expect(store.get('task-2')).toBeDefined();
  });

  it('refuses a new task when every slot is still running', () => {
    const store = new TaskStore({ createId: sequentialIds(), maxTasks: 1 });
    store.create('one');
    expect(store.create('two')).toBeUndefined();
    expect(store.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The extension, end to end over an in-memory MCP connection
// ---------------------------------------------------------------------------

/** A healthy one-queue pg-boss whose probe can be held open to keep a task `working`. */
function fakeAdapter(gate?: Promise<void>): QueueAdapter {
  return {
    name: 'fake',
    probeSchema: async () => {
      if (gate !== undefined) await gate;
      return schemaProbe();
    },
    now: () => Promise.resolve(new Date(NOW)),
    queueConfigs: () => Promise.resolve([queueConfig()]),
    queueOverview: () => Promise.resolve([queueSummary()]),
    failedJobs: () => Promise.resolve([]),
    failureBreakdown: () => Promise.resolve([]),
    stuckJobs: () => Promise.resolve([]),
    jobDetail: () => Promise.resolve(null),
    schedules: () => Promise.resolve([]),
    lastFiredAt: () => Promise.resolve(new Map()),
    duplicateFirings: () => Promise.resolve([]),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const config = loadConfig({ QUEUE_DOCTOR_DATABASE_URL: 'postgres://unused/db' });
const logger = createLogger('silent');

function factory(adapter: QueueAdapter, taskStore?: TaskStore): ServerFactory {
  return ({ era }) =>
    buildServer({
      adapter,
      config,
      logger,
      logProvider: new NullLogProvider(),
      era,
      ...(taskStore === undefined ? {} : { taskStore }),
    });
}

function textOf(result: unknown): unknown {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return JSON.parse(content[0]!.text);
}

/** The shape `diagnose` answers with: a summary and a findings list. */
function isDiagnosis(value: unknown): boolean {
  const body = value as { summary?: unknown; findings?: unknown };
  return typeof body.summary === 'object' && body.summary !== null && Array.isArray(body.findings);
}

describe('diagnose as a task', () => {
  let connection: ConnectedClient | undefined;
  afterEach(async () => {
    await connection?.close();
    connection = undefined;
  });

  async function open(era: Era, tasks: boolean, adapter = fakeAdapter(), store?: TaskStore) {
    connection = await connect(factory(adapter, store), { era, tasks });
    return connection.client;
  }

  it('advertises the extension on a 2026-07-28 connection', async () => {
    const client = await open('modern', true);
    expect(client.getServerCapabilities()?.extensions).toHaveProperty(['io.modelcontextprotocol/tasks']);
  });

  it('returns a task handle when the client declares the extension, and the polled result is the diagnosis', async () => {
    const client = await open('modern', true);

    const answer = await callTool(client, 'diagnose');
    expect(isTaskHandle(answer)).toBe(true);
    if (!isTaskHandle(answer)) return;
    expect(answer).toMatchObject({ resultType: 'task', status: 'working' });
    expect(answer.ttlMs).toBeGreaterThan(0);

    const settled = await pollUntilSettled(client, answer.taskId);
    expect(settled.status).toBe('completed');
    if (settled.status !== 'completed') return;
    expect(settled.result['isError']).toBeUndefined();
    expect(settled.result['resultType']).toBe('complete');
    expect(isWireCallToolResult(settled.result)).toBe(true);
    expect(isDiagnosis(textOf(settled.result))).toBe(true);
  });

  it('gives the same answer synchronously as through a task', async () => {
    const client = await open('modern', true);
    const handle = await callTool(client, 'diagnose', { windowHours: 6 });
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    const settled = await pollUntilSettled(client, handle.taskId);
    await connection!.close();

    const syncClient = await open('modern', false);
    const sync = await callTool(syncClient, 'diagnose', { windowHours: 6 });
    expect(isTaskHandle(sync)).toBe(false);
    expect(settled.status === 'completed' && settled.result['content']).toEqual(sync['content']);
  });

  it.each<[string, Era, boolean]>([
    ['a 2026-07-28 client that did not declare the extension', 'modern', false],
    ['a 2025-era client (initialize handshake), as Claude Code and Codex speak today', 'legacy', false],
    ['a 2025-era client even if it lists the extension', 'legacy', true],
  ])('answers synchronously for %s', async (_label, era, tasks) => {
    const client = await open(era, tasks);
    const answer = await callTool(client, 'diagnose');
    expect(isTaskHandle(answer)).toBe(false);
    expect(isDiagnosis(textOf(answer))).toBe(true);
  });

  it('never installs the extension on a 2025-era connection, whatever _meta the client sends', async () => {
    const client = await open('legacy', true);
    expect(client.getServerCapabilities()?.extensions ?? {}).not.toHaveProperty([
      'io.modelcontextprotocol/tasks',
    ]);
    const answer = await callTool(client, 'diagnose', {}, {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {
        extensions: { 'io.modelcontextprotocol/tasks': {} },
      },
    });
    expect(isTaskHandle(answer)).toBe(false);
  });

  it('rejects malformed arguments on the call itself rather than in a failed task', async () => {
    const client = await open('modern', true);
    await expect(callTool(client, 'diagnose', ['not', 'an', 'object'])).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('keeps every other tool synchronous even when the client opts in', async () => {
    const client = await open('modern', true);
    const answer = await callTool(client, 'server_info');
    expect(isTaskHandle(answer)).toBe(false);
    expect(textOf(answer)).toMatchObject({ database: { reachable: true } });
  });

  it('reports a tool error as a completed task carrying isError, not a failed one', async () => {
    const adapter = fakeAdapter();
    adapter.probeSchema = () => Promise.reject(new Error('connection refused'));
    const client = await open('modern', true, adapter);

    const handle = await callTool(client, 'diagnose');
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    const settled = await pollUntilSettled(client, handle.taskId);
    expect(settled.status).toBe('completed');
    expect(settled.status === 'completed' && settled.result['isError']).toBe(true);
  });

  it('shows working while the diagnosis runs, and cancel stops it', async () => {
    const gate = deferred();
    const client = await open('modern', true, fakeAdapter(gate.promise));

    const handle = await callTool(client, 'diagnose');
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    expect((await getTask(client, handle.taskId)).status).toBe('working');

    await expect(cancelTask(client, handle.taskId)).resolves.toBeDefined();
    gate.resolve();
    // Let the abandoned run finish; its result must not overwrite the cancel.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await getTask(client, handle.taskId)).status).toBe('cancelled');
  });

  it('hands the task signal to the queries, so tasks/cancel reaches work already running', async () => {
    let seen: AbortSignal | undefined;
    const started = deferred();
    const adapter: QueueAdapter = {
      ...fakeAdapter(),
      // Stands in for a query: it reads the signal from async context, as
      // ReadOnlyDb does, and holds the task open until that signal fires.
      probeSchema: async () => {
        seen = currentSignal();
        started.resolve();
        await new Promise<void>((resolve) =>
          seen?.addEventListener('abort', () => resolve(), { once: true }),
        );
        return schemaProbe();
      },
    };
    const client = await open('modern', true, adapter);

    const handle = await callTool(client, 'diagnose');
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    await started.promise;
    expect(seen?.aborted).toBe(false);

    await cancelTask(client, handle.taskId);
    expect(seen?.aborted).toBe(true);
  });

  it('acknowledges tasks/update for a known task (diagnose never asks for input)', async () => {
    const client = await open('modern', true);
    const handle = await callTool(client, 'diagnose');
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    await expect(updateTask(client, handle.taskId)).resolves.toBeDefined();
  });

  it.each([
    ['tasks/get', getTask],
    ['tasks/update', updateTask],
    ['tasks/cancel', cancelTask],
  ] as const)('%s rejects an unknown task id with -32602', async (_method, call) => {
    const client = await open('modern', true);
    await expect(call(client, 'no-such-task')).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects tasks/get with -32021 when the request does not declare the extension', async () => {
    const client = await open('modern', false);
    await expect(getTask(client, 'anything')).rejects.toMatchObject({ code: -32021 });
  });

  it('forgets an expired task: tasks/get then reports it as not found', async () => {
    const time = clock(Date.parse(NOW));
    const store = new TaskStore({ now: time.now, ttlMs: 1000 });
    const client = await open('modern', true, fakeAdapter(), store);
    const handle = await callTool(client, 'diagnose');
    if (!isTaskHandle(handle)) throw new Error('expected a task');
    time.advance(1000);
    await expect(getTask(client, handle.taskId)).rejects.toMatchObject({ code: -32602 });
  });

  it('falls back to a synchronous answer when the task store is full of running work', async () => {
    // Hold only the first diagnosis open, so its slot is certainly still
    // occupied when the second call arrives, however the calls interleave.
    const gate = deferred();
    const adapter = fakeAdapter();
    let probes = 0;
    adapter.probeSchema = async () => {
      if (++probes === 1) await gate.promise;
      return schemaProbe();
    };
    const store = new TaskStore({ maxTasks: 1 });
    const client = await open('modern', true, adapter, store);

    const first = await callTool(client, 'diagnose');
    expect(isTaskHandle(first)).toBe(true);
    const second = await callTool(client, 'diagnose');
    expect(isTaskHandle(second)).toBe(false);
    gate.resolve();
  });
});
