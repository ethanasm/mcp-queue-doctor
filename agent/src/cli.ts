#!/usr/bin/env -S npx tsx
/* eslint-disable no-console -- a CLI: the terminal is its interface. */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { userInfo } from 'node:os';

import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';

import { ClaudeAnalyst } from './analyst.js';
import { ClaudeCodeAnalyst } from './claude-code-analyst.js';
import { loadAgentConfig } from './config.js';
import { McpQueueTools } from './mcp.js';
import { formatApproval } from './report.js';
import { TriageAgent, type IncidentView } from './triage.js';

const USAGE = `queue-triage: on-call triage over mcp-queue-doctor

  poll                      Diagnose once and triage any new finding
  watch [--interval 60]     Poll every N seconds until interrupted
  pending                   List incidents waiting for a human
  show <id>                 Show one incident and its approval request
  approve <id> [--by name] [--note text]
  reject <id>  [--by name] [--note text]

Nothing is ever written to a queue except by "approve", and only the exact
change the server previewed.`;

function printView(view: IncidentView): void {
  if (view.approval !== null) {
    console.log(`\n${'='.repeat(78)}\nAPPROVAL NEEDED\n${formatApproval(view.approval)}\n${'='.repeat(78)}`);
    return;
  }
  const r = view.record;
  console.log(`\n[${r.status}] ${r.id}\n  ${r.title}\n  ${r.detail}`);
  if (r.reportPath !== null) console.log(`  note: ${r.reportPath}`);
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      interval: { type: 'string', default: '60' },
      by: { type: 'string', default: userInfo().username },
      note: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, id] = positionals;
  if (values.help === true || command === undefined) {
    console.log(USAGE);
    return;
  }

  const config = loadAgentConfig();
  mkdirSync(config.stateDir, { recursive: true });
  const checkpointer = SqliteSaver.fromConnString(join(config.stateDir, 'checkpoints.sqlite'));
  const queue = await McpQueueTools.connect(config.server);
  const agent = new TriageAgent({
    queue,
    analyst:
      config.analyst === 'claude-code'
        ? new ClaudeCodeAnalyst({
            bin: config.claudeBin,
            model: config.model,
            effort: config.effort,
            maxToolCalls: config.maxTurns * 3,
            readServer: config.readServer,
          })
        : new ClaudeAnalyst({ model: config.model, effort: config.effort, maxTurns: config.maxTurns }),
    checkpointer,
    stateDir: config.stateDir,
    minSeverity: config.minSeverity,
    cooldownHours: config.cooldownHours,
  });

  try {
    switch (command) {
      case 'poll': {
        if (!config.writesEnabled) {
          console.log('Note: no QUEUE_DOCTOR_WRITE_DATABASE_URL, so proposals cannot be previewed or executed.');
        }
        const views = await agent.poll();
        if (views.length === 0) console.log('No new findings to triage.');
        views.forEach(printView);
        break;
      }
      case 'watch': {
        const seconds = Number(values.interval);
        console.log(`Watching every ${seconds}s. Ctrl-C to stop.`);
        let stopping = false;
        process.on('SIGINT', () => {
          stopping = true;
        });
        while (!stopping) {
          try {
            const views = await agent.poll();
            console.log(`${new Date().toISOString()} poll: ${views.length} new incident(s)`);
            views.forEach(printView);
          } catch (err) {
            console.error(`${new Date().toISOString()} poll failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          for (let waited = 0; waited < seconds && !stopping; waited++) {
            await new Promise((done) => setTimeout(done, 1000));
          }
        }
        break;
      }
      case 'pending': {
        const pending = await agent.pending();
        if (pending.length === 0) console.log('Nothing awaiting approval.');
        pending.forEach(printView);
        break;
      }
      case 'show': {
        if (id === undefined) throw new Error('show needs an incident id');
        const view = await agent.view(id);
        printView(view);
        break;
      }
      case 'approve':
      case 'reject': {
        if (id === undefined) throw new Error(`${command} needs an incident id`);
        const view = await agent.decide(id, {
          decision: command,
          by: values.by,
          ...(values.note === undefined ? {} : { note: values.note }),
        });
        printView(view);
        break;
      }
      default:
        console.log(USAGE);
        process.exitCode = 2;
    }
  } finally {
    await queue.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
