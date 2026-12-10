/**
 * Re-judge and re-score a finished eval without re-running the agents:
 *
 *   npm run eval:rejudge -- eval/results/<date>
 *   npm run eval:rejudge -- eval/results/<date> --backend claude-code
 *   npm run eval:rejudge -- eval/results/<date>-hard --scenario hard
 *
 * Reads the answers in runs.json, asks the judge again under the current
 * rubric, and rewrites runs.json and summary.md in place. For when the rubric
 * or the scoring changes, or to see how much the judge itself varies.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { useScenario } from './answer-key.js';
import { chooseBackend } from './backends/select.js';
import { writeResults, type RecordedRun } from './report.js';
import { scoreRun } from './score.js';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    backend: { type: 'string', default: 'auto' },
    // A results directory named <date>-hard... was a hard-scenario run.
    scenario: { type: 'string' },
  },
});
const dir = positionals[0];
if (dir === undefined) throw new Error('usage: rejudge <results dir> [--backend auto|api|claude-code]');

async function main(dir: string): Promise<void> {
  useScenario(args.scenario ?? (path.basename(path.resolve(dir)).includes('-hard') ? 'hard' : 'default'));
  const previous = JSON.parse(readFileSync(path.join(dir, 'runs.json'), 'utf8')) as RecordedRun[];
  const backend = await chooseBackend(args.backend);

  const recorded: RecordedRun[] = [];
  for (const old of previous) {
    const { verdict, usage } = await backend.judge(old.run.answer);
    const score = scoreRun(old.run.answer, verdict);
    console.log(
      `[${old.run.condition} #${old.run.trial}] diagnosis P ${old.score.diagnosis.precision.toFixed(2)} -> ` +
        `${score.diagnosis.precision.toFixed(2)}, R ${old.score.diagnosis.recall.toFixed(2)} -> ` +
        `${score.diagnosis.recall.toFixed(2)}`,
    );
    recorded.push({ run: old.run, verdict, score, judgeUsage: usage });
  }

  const trials = Math.max(...recorded.map((r) => r.run.trial));
  const date = path.basename(path.resolve(dir));
  const markdown = writeResults(dir, recorded, {
    date,
    backend: backend.name,
    reportsCost: backend.reportsCost,
    trials,
  });
  console.log(`\n${markdown}`);
}

main(dir).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
