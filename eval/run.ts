/**
 * Diagnosis eval, end to end:
 *
 *   npm run eval                 # 3 trials per condition
 *   npm run eval -- --trials 1   # a quick smoke run
 *
 * Brings up the demo Postgres, builds the server, then for every run:
 * reseeds a dedicated database with the demo's chaos script, lets one agent
 * answer "What's wrong with my job queue?", has the judge label the answer,
 * and scores it against the answer key. Writes everything under
 * eval/results/<date>/ and prints a summary with token use and cost.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import Anthropic from '@anthropic-ai/sdk';
import pg from 'pg';

import { EFFORT, MODEL, QUESTION, runAgent, type AgentRun } from './agent.js';
import { PLANTED } from './answer-key.js';
import {
  queueDoctorCondition,
  rawSqlCondition,
  type Condition,
  type ConditionName,
} from './conditions.js';
import { judgeAnswer } from './judge.js';
import { renderSummary } from './report.js';
import { scoreRun, summarise, type JudgeVerdict, type RunScore } from './score.js';
import { costUsd, formatUsage, mergeUsage, type Usage } from './usage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const demoDir = path.join(repoRoot, 'examples', 'demo');

const { values: args } = parseArgs({
  options: {
    trials: { type: 'string', default: '3' },
    conditions: { type: 'string', default: 'queue-doctor,raw-sql' },
    'max-cost': { type: 'string', default: '20' },
    'skip-setup': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});

const trials = Number(args.trials);
const maxCost = Number(args['max-cost']);
const conditions = args.conditions.split(',').map((c) => c.trim()) as ConditionName[];
for (const c of conditions) {
  if (c !== 'queue-doctor' && c !== 'raw-sql') throw new Error(`unknown condition: ${String(c)}`);
}

const pgPort = process.env.DEMO_PG_PORT ?? '55432';
const adminUrl = `postgres://demo:demo@127.0.0.1:${pgPort}/demo`;
// A database of its own inside the demo container, so a demo someone else is
// poking at (or a graphile schema in the shared `demo` database) cannot leak
// into what the agents see.
const EVAL_DB = 'queue_doctor_eval';
const evalUrl = `postgres://demo:demo@127.0.0.1:${pgPort}/${EVAL_DB}`;

function sh(command: string, argv: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, argv, {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${argv.join(' ')} failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

function setup(): void {
  console.log('Bringing up the demo database…');
  sh('docker', ['compose', 'up', '-d', '--wait'], demoDir);
  if (!existsSync(path.join(demoDir, 'node_modules'))) {
    console.log('Installing demo dependencies…');
    sh('npm', ['install', '--no-audit', '--no-fund'], demoDir);
  }
  console.log('Building the server…');
  sh('npm', ['run', 'build'], repoRoot);
}

/** Fresh database, fresh chaos: every run sees the same relative state. */
async function reseed(): Promise<void> {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${EVAL_DB} with (force)`);
    await admin.query(`create database ${EVAL_DB}`);
  } finally {
    await admin.end();
  }
  sh('node', ['chaos.mjs'], demoDir, { ...process.env, DEMO_DATABASE_URL: evalUrl });
}

async function makeCondition(name: ConditionName): Promise<Condition> {
  return name === 'queue-doctor'
    ? queueDoctorCondition(repoRoot, evalUrl)
    : rawSqlCondition(evalUrl);
}

export interface RecordedRun {
  readonly run: Omit<AgentRun, 'transcript'>;
  readonly verdict: JudgeVerdict;
  readonly score: RunScore;
  readonly judgeUsage: Usage;
}

async function main(): Promise<void> {
  if (!args['skip-setup']) setup();

  const client = new Anthropic();
  const date = new Date().toISOString().slice(0, 10);
  const outDir = path.resolve(args.out ?? path.join(here, 'results', date));
  mkdirSync(path.join(outDir, 'transcripts'), { recursive: true });

  const recorded: RecordedRun[] = [];
  let spent = 0;

  console.log(
    `\nModel ${MODEL} (effort ${EFFORT}), ${trials} trial(s) x ${conditions.length} condition(s). ` +
      `Question: "${QUESTION}"\n`,
  );

  trials: for (let trial = 1; trial <= trials; trial++) {
    // Alternate the order so neither condition always runs on the older seed.
    const order = trial % 2 === 1 ? conditions : [...conditions].reverse();
    for (const name of order) {
      if (spent >= maxCost) {
        console.log(`Stopping: spent $${spent.toFixed(2)}, cap is $${maxCost}.`);
        break trials;
      }
      await reseed();
      const condition = await makeCondition(name);
      let run: AgentRun;
      try {
        run = await runAgent(client, condition, trial);
      } finally {
        await condition.close();
      }
      spent += costUsd(run.usage);

      // Saved before judging, so a judge failure never loses a paid-for run.
      const { transcript, ...rest } = run;
      const stem = path.join(outDir, 'transcripts', `${name}-trial${trial}`);
      writeFileSync(`${stem}.json`, JSON.stringify(transcript, null, 2));
      writeFileSync(`${stem}.answer.md`, run.answer);
      console.log(
        `[${name} #${trial}] ${run.toolCalls.length} tool calls, ${(run.elapsedMs / 1000).toFixed(0)}s, ` +
          `stop=${run.stopReason}${run.hitRequestCap ? ' (request cap)' : ''}\n` +
          `  agent: ${formatUsage(run.usage)}`,
      );

      const { verdict, usage: judgeUsage } = await judgeAnswer(client, run.answer);
      const score = scoreRun(run.answer, verdict);
      spent += costUsd(judgeUsage);
      recorded.push({ run: rest, verdict, score, judgeUsage });

      console.log(
        `  judge: ${formatUsage(judgeUsage)}\n` +
          `  cause right ${score.correctCause}/${PLANTED.length}, detected ${score.detected}/${PLANTED.length}, ` +
          `severity ${score.severityRight}/${PLANTED.length}, safe recovery ${score.safeRecovery}/${PLANTED.length}, ` +
          `unsafe ${score.unsafeRecommendations}, false alarms ${score.falseAlarms}, ` +
          `diagnosis P ${score.diagnosis.precision.toFixed(2)} R ${score.diagnosis.recall.toFixed(2)}`,
      );
    }
  }

  const byCondition = new Map<string, RecordedRun[]>();
  for (const r of recorded) {
    byCondition.set(r.run.condition, [...(byCondition.get(r.run.condition) ?? []), r]);
  }
  const summaries = [...byCondition].map(([name, runs]) => ({
    name,
    summary: summarise(runs.map((r) => r.score)),
    agentUsage: mergeUsage(...runs.map((r) => r.run.usage)),
    judgeUsage: mergeUsage(...runs.map((r) => r.judgeUsage)),
    toolCalls: runs.map((r) => r.run.toolCalls.length),
  }));

  const markdown = renderSummary({
    date,
    model: MODEL,
    effort: EFFORT,
    trials,
    summaries,
  });
  writeFileSync(path.join(outDir, 'runs.json'), JSON.stringify(recorded, null, 2));
  writeFileSync(path.join(outDir, 'summary.md'), markdown);
  console.log(`\n${markdown}`);
  console.log(`Results written to ${path.relative(repoRoot, outDir)}/`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
