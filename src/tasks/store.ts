import { randomUUID } from 'node:crypto';

import type {
  CompletedTaskV2,
  CreateTaskResultV2,
  DetailedTaskV2,
  ErrorV2,
  TaskStatusV2,
} from '@modelcontextprotocol/ext-tasks/core/v2';

/** A completed task's `result`: the JSON object the synchronous call would have returned. */
export type TaskResult = CompletedTaskV2['result'];

/**
 * Task state for the `io.modelcontextprotocol/tasks` extension.
 *
 * In memory on purpose. This server runs over stdio, one process per client,
 * so the process *is* the session and a task cannot outlive the connection
 * that created it. "Durably created" (the spec's bar before a task handle may
 * be returned) means: in this map before the handle leaves. A deployment
 * behind a load balancer would need a shared store instead, and this class is
 * the seam to swap.
 *
 * Bounded twice: every task expires `ttlMs` after creation, and the map holds
 * at most `maxTasks`. At capacity the oldest finished task is evicted; if every
 * slot is still running, `create` returns `undefined` and the caller answers
 * synchronously instead. Refusing to start a diagnosis because too many are in
 * flight would be worse than blocking on one.
 */

type TerminalStatus = 'completed' | 'failed' | 'cancelled';

const TERMINAL: ReadonlySet<TaskStatusV2> = new Set<TaskStatusV2>(['completed', 'failed', 'cancelled']);

export function isTerminal(status: TaskStatusV2): status is TerminalStatus {
  return TERMINAL.has(status);
}

export interface TaskRecord {
  readonly taskId: string;
  readonly createdAtMs: number;
  readonly ttlMs: number;
  readonly pollIntervalMs: number;
  /**
   * Aborted when the task is cancelled or expires. Handed to the tool as its
   * request signal and, through async context, to every query the tool runs,
   * so a cancel stops statements already in flight (see `db/cancellation.ts`).
   */
  readonly controller: AbortController;
  status: Exclude<TaskStatusV2, 'input_required'>;
  statusMessage: string;
  lastUpdatedAtMs: number;
  result?: TaskResult;
  error?: ErrorV2;
}

export interface TaskStoreOptions {
  /** Lifetime from creation. Default 10 minutes: a diagnosis is a snapshot, and it goes stale. */
  readonly ttlMs?: number;
  /** Suggested client polling cadence. Default 1s. */
  readonly pollIntervalMs?: number;
  /** Most tasks held at once, finished or not. Default 64. */
  readonly maxTasks?: number;
  readonly now?: () => number;
  /** Task ids double as bearer tokens for their state, so the default is a v4 UUID (122 random bits). */
  readonly createId?: () => string;
}

export class TaskStore {
  readonly #tasks = new Map<string, TaskRecord>();
  readonly #ttlMs: number;
  readonly #pollIntervalMs: number;
  readonly #maxTasks: number;
  readonly #now: () => number;
  readonly #createId: () => string;

  constructor(options: TaskStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.#pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.#maxTasks = options.maxTasks ?? 64;
    this.#now = options.now ?? Date.now;
    this.#createId = options.createId ?? randomUUID;
  }

  get size(): number {
    this.#purgeExpired();
    return this.#tasks.size;
  }

  /** A new `working` task, or `undefined` when every slot holds a running task. */
  create(statusMessage: string): TaskRecord | undefined {
    this.#purgeExpired();
    if (this.#tasks.size >= this.#maxTasks && !this.#evictOldestTerminal()) return undefined;

    const now = this.#now();
    const record: TaskRecord = {
      taskId: this.#createId(),
      createdAtMs: now,
      lastUpdatedAtMs: now,
      ttlMs: this.#ttlMs,
      pollIntervalMs: this.#pollIntervalMs,
      controller: new AbortController(),
      status: 'working',
      statusMessage,
    };
    this.#tasks.set(record.taskId, record);
    return record;
  }

  /** The live task, or `undefined` if it never existed or has expired. */
  get(taskId: string): TaskRecord | undefined {
    this.#purgeExpired();
    return this.#tasks.get(taskId);
  }

  complete(taskId: string, result: TaskResult, statusMessage: string): void {
    this.#settle(taskId, (record) => {
      record.status = 'completed';
      record.result = result;
      record.statusMessage = statusMessage;
    });
  }

  fail(taskId: string, error: ErrorV2, statusMessage: string): void {
    this.#settle(taskId, (record) => {
      record.status = 'failed';
      record.error = error;
      record.statusMessage = statusMessage;
    });
  }

  /**
   * Cancel a running task. A task that already finished keeps its outcome: the
   * spec does not promise a transition to `cancelled`, and discarding a
   * finished diagnosis because a cancel lost the race would throw away an
   * answer the client can still use.
   */
  cancel(taskId: string): void {
    this.#settle(taskId, (record) => {
      record.status = 'cancelled';
      record.statusMessage = 'Cancelled by the client.';
      record.controller.abort();
    });
  }

  /** Abort everything still running and forget every task. */
  clear(): void {
    for (const record of this.#tasks.values()) record.controller.abort();
    this.#tasks.clear();
  }

  /** Apply a terminal transition once; later transitions are ignored. */
  #settle(taskId: string, apply: (record: TaskRecord) => void): void {
    const record = this.get(taskId);
    if (record === undefined || isTerminal(record.status)) return;
    apply(record);
    record.lastUpdatedAtMs = this.#now();
  }

  #purgeExpired(): void {
    const now = this.#now();
    for (const [taskId, record] of this.#tasks) {
      if (now - record.createdAtMs >= record.ttlMs) {
        record.controller.abort();
        this.#tasks.delete(taskId);
      }
    }
  }

  #evictOldestTerminal(): boolean {
    // Map iteration order is insertion order, so the first terminal task found
    // is the oldest one.
    for (const [taskId, record] of this.#tasks) {
      if (isTerminal(record.status)) {
        this.#tasks.delete(taskId);
        return true;
      }
    }
    return false;
  }
}

/** The wire shape of a task, as `tasks/get` and the creating `tools/call` return it. */
export function toWireTask(record: TaskRecord): DetailedTaskV2 {
  const base = {
    taskId: record.taskId,
    statusMessage: record.statusMessage,
    createdAt: new Date(record.createdAtMs).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAtMs).toISOString(),
    ttlMs: record.ttlMs,
    pollIntervalMs: record.pollIntervalMs,
  };
  switch (record.status) {
    case 'completed':
      return { ...base, status: 'completed', result: record.result ?? {} };
    case 'failed':
      return {
        ...base,
        status: 'failed',
        error: record.error ?? { code: -32603, message: 'Task failed' },
      };
    case 'working':
    case 'cancelled':
      return { ...base, status: record.status };
  }
}

/** The handle a task-backed `tools/call` returns in place of its result. */
export function toCreateTaskResult(record: TaskRecord): CreateTaskResultV2 {
  return {
    resultType: 'task',
    taskId: record.taskId,
    status: record.status,
    statusMessage: record.statusMessage,
    createdAt: new Date(record.createdAtMs).toISOString(),
    lastUpdatedAt: new Date(record.lastUpdatedAtMs).toISOString(),
    ttlMs: record.ttlMs,
    pollIntervalMs: record.pollIntervalMs,
  };
}
