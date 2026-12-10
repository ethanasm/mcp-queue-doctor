/**
 * Diagnosis eval, end to end:
 *
 *   npm run eval                          # 3 trials per condition
 *   npm run eval -- --trials 1            # smoke run
 *   npm run eval -- --backend claude-code # force a backend
 *
 * Brings up the demo Postgres, builds the server, then for every run:
 * reseeds a dedicated database with the demo's chaos script, lets one agent
 * answer "What's wrong with my job queue?", has the judge label the answer,
 * and scores it against the answer key. Writes everything under
 * eval/results/<date>/ and prints a summary with token use per run.
 *
 * Backends: `api` (Claude API, needs a funded ANTHROPIC_API_KEY) or
 * `claude-code` (`claude -p` on the CLI's own login). `auto`, the default,
 * uses the API when a key is set and answers, and Claude Code otherwise.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import pg from 'pg';

import { EFFORT, MODEL, QUESTION } from './agent.js';
import { PLANTED, SCENARIO_NAMES, useScenario } from './answer-key.js';
import { chooseBackend } from './backends/select.js';
import { CONDITION_NAMES, serverSpec, type ConditionName } from './conditions.js';
import { writeResults, type RecordedRun } from './report.js';
import { scoreRun } from './score.js';
import { costUsd, formatUsage } from './usage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const demoDir = path.join(repoRoot, 'examples', 'demo');

const { values: args } = parseArgs({
  options: {
    trials: { type: 'string', default: '3' },
    conditions: { type: 'string', default: CONDITION_NAMES.join(',') },
    backend: { type: 'string', default: 'auto' },
    'max-cost': { type: 'string', default: '20' },
    'skip-setup': { type: 'boolean', default: false },
    scenario: { type: 'string', default: 'default' },
    out: { type: 'string' },
  },
});

const scenario = useScenario(args.scenario);

const trials = Number(args.trials);
const maxCost = Number(args['max-cost']);
const conditions = args.conditions.split(',').map((c) => c.trim()) as ConditionName[];
for (const c of conditions) {
  if (!CONDITION_NAMES.includes(c)) throw new Error(`unknown condition: ${String(c)}`);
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
  sh('node', [scenario.seedScript], demoDir, { ...process.env, DEMO_DATABASE_URL: evalUrl });
}

async function main(): Promise<void> {
  if (!args['skip-setup']) setup();
  const backend = await chooseBackend(args.backend);

  const date = new Date().toLocaleDateString('sv-SE');
  const stem = scenario.name === 'default' ? date : `${date}-${scenario.name}`;
  const outDir = path.resolve(args.out ?? path.join(here, 'results', stem));
  mkdirSync(path.join(outDir, 'transcripts'), { recursive: true });

  const recorded: RecordedRun[] = [];
  let spent = 0;

  console.log(
    `\nModel ${MODEL} (effort ${EFFORT}), ${trials} trial(s) x ${conditions.length} condition(s), ` +
      `backend ${backend.name}, scenario ${scenario.name} (${SCENARIO_NAMES.join('|')}). Question: "${QUESTION}"\n`,
  );

  trials: for (let trial = 1; trial <= trials; trial++) {
    // Alternate the order so neither condition always goes first.
    const order = trial % 2 === 1 ? conditions : [...conditions].reverse();
    for (const name of order) {
      if (backend.reportsCost && spent >= maxCost) {
        console.log(`Stopping: spent $${spent.toFixed(2)}, cap is $${maxCost}.`);
        break trials;
      }
      await reseed();
      const run = await backend.runAgent(name, serverSpec(name, repoRoot, evalUrl), trial);
      spent += costUsd(run.usage);

      // Saved before judging, so a judge failure never loses a finished run.
      const { transcript, ...rest } = run;
      const stem = path.join(outDir, 'transcripts', `${name}-trial${trial}`);
      writeFileSync(`${stem}.json`, JSON.stringify(transcript, null, 2));
      writeFileSync(`${stem}.answer.md`, `${run.answer}\n`);
      const side = Object.entries(run.sideUsage)
        .map(([model, usage]) => `${model}: ${formatUsage(usage, false)}`)
        .join('; ');
      console.log(
        `[${name} #${trial}] ${run.toolCalls.length} tool calls, ${(run.elapsedMs / 1000).toFixed(0)}s, ` +
          `stop=${run.stopReason}${run.hitTurnCap ? ' (turn cap)' : ''}\n` +
          `  agent: ${formatUsage(run.usage, backend.reportsCost)}` +
          (side === '' ? '' : `\n  background models: ${side}`),
      );

      const { verdict, usage: judgeUsage } = await backend.judge(run.answer);
      const score = scoreRun(run.answer, verdict);
      spent += costUsd(judgeUsage);
      recorded.push({ run: rest, verdict, score, judgeUsage });

      console.log(
        `  judge: ${formatUsage(judgeUsage, backend.reportsCost)}\n` +
          `  cause right ${score.correctCause}/${PLANTED.length}, detected ${score.detected}/${PLANTED.length}, ` +
          `severity ${score.severityRight}/${PLANTED.length}, safe recovery ${score.safeRecovery}/${PLANTED.length}, ` +
          `unsafe ${score.unsafeRecommendations}, false alarms ${score.falseAlarms}, ` +
          `diagnosis P ${score.diagnosis.precision.toFixed(2)} R ${score.diagnosis.recall.toFixed(2)}`,
      );
    }
  }

  const markdown = writeResults(outDir, recorded, {
    date,
    backend: backend.name,
    reportsCost: backend.reportsCost,
    trials,
  });
  console.log(`\n${markdown}`);
  console.log(`Results written to ${path.relative(repoRoot, outDir)}/`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
