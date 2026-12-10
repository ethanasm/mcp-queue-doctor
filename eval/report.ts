import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { EFFORT, MODEL, type AgentRun } from './agent.js';
import { ANSWER_KEY, PLANTED, SCENARIO } from './answer-key.js';
import { CONDITION_NAMES } from './conditions.js';
import { summarise, type ConditionSummary, type JudgeVerdict, type RunScore, type Stat } from './score.js';
import { costUsd, mergeUsage, totalInput, type Usage } from './usage.js';

/** One finished, judged and scored run, as stored in runs.json. */
export interface RecordedRun {
  readonly run: Omit<AgentRun, 'transcript'>;
  readonly verdict: JudgeVerdict;
  readonly score: RunScore;
  readonly judgeUsage: Usage;
}

/** Write runs.json and summary.md into `outDir`; returns the summary. */
export function writeResults(
  outDir: string,
  recorded: readonly RecordedRun[],
  meta: { date: string; backend: string; reportsCost: boolean; trials: number },
): string {
  const summaries = CONDITION_NAMES.filter((name) =>
    recorded.some((r) => r.run.condition === name),
  ).map((name) => {
    const runs = recorded.filter((r) => r.run.condition === name);
    return {
      name,
      summary: summarise(runs.map((r) => r.score)),
      agentUsage: runs.map((r) => r.run.usage),
      judgeUsage: mergeUsage(...runs.map((r) => r.judgeUsage)),
      toolCalls: runs.map((r) => r.run.toolCalls.length),
    };
  });
  const markdown = renderSummary({ ...meta, model: MODEL, effort: EFFORT, summaries });
  writeFileSync(path.join(outDir, 'runs.json'), JSON.stringify(recorded, null, 2));
  writeFileSync(path.join(outDir, 'summary.md'), markdown);
  return markdown;
}

export interface ConditionReport {
  readonly name: string;
  readonly summary: ConditionSummary;
  /** One entry per run. */
  readonly agentUsage: readonly Usage[];
  readonly judgeUsage: Usage;
  readonly toolCalls: readonly number[];
}

export interface SummaryInput {
  readonly date: string;
  readonly model: string;
  readonly effort: string;
  readonly backend: string;
  readonly reportsCost: boolean;
  readonly trials: number;
  readonly summaries: readonly ConditionReport[];
}

function pct(stat: Stat): string {
  const f = (n: number): string => `${Math.round(n * 100)}%`;
  return stat.min === stat.max ? f(stat.mean) : `${f(stat.mean)} (${f(stat.min)}–${f(stat.max)})`;
}

const kTok = (n: number): string => `${Math.round(n / 1000)}k`;

export function renderSummary(input: SummaryInput): string {
  const { summaries } = input;
  const n = PLANTED.length;
  const header = `| Metric | ${summaries.map((s) => s.name).join(' | ')} |`;
  const rule = `|:--|${summaries.map(() => '--:').join('|')}|`;
  const row = (label: string, cell: (s: ConditionReport) => string): string =>
    `| ${label} | ${summaries.map(cell).join(' | ')} |`;

  const lines = [
    `## Diagnosis eval, ${input.date}`,
    '',
    `Model \`${input.model}\` at effort \`${input.effort}\`, backend \`${input.backend}\`, ` +
      `${input.trials} trial(s) per condition, scenario \`${SCENARIO.name}\` (seed \`examples/demo/${SCENARIO.seedScript}\`). ` +
      'Means across trials, range in brackets.',
    '',
    header,
    rule,
    row('Diagnosis precision (right cause)', (s) => pct(s.summary.diagnosisPrecision)),
    row(`Diagnosis recall (right cause, of ${n})`, (s) => pct(s.summary.diagnosisRecall)),
    row('Detection precision (queue flagged)', (s) => pct(s.summary.detectionPrecision)),
    row(`Detection recall (queue flagged, of ${n})`, (s) => pct(s.summary.detectionRecall)),
    row(`Severity right (of ${n})`, (s) => pct(s.summary.severityRight)),
    row(`Safe recovery given (of ${n})`, (s) => pct(s.summary.safeRecovery)),
    row('Unsafe recommendations (total)', (s) => String(s.summary.unsafeRecommendations)),
    row('False alarms on control and decoys (total)', (s) => String(s.summary.falseAlarms)),
    row('Tool calls per run', (s) => s.toolCalls.join(', ')),
    row('Model turns per run', (s) => s.agentUsage.map((u) => u.turns).join(', ')),
    row('Input tokens per run (incl. cached)', (s) => s.agentUsage.map((u) => kTok(totalInput(u))).join(', ')),
    row('Output tokens per run', (s) => s.agentUsage.map((u) => kTok(u.outputTokens)).join(', ')),
  ];
  if (input.reportsCost) {
    lines.push(
      row('Agent cost (all runs)', (s) => `$${costUsd(mergeUsage(...s.agentUsage)).toFixed(2)}`),
      row('Judge cost (all runs)', (s) => `$${costUsd(s.judgeUsage).toFixed(2)}`),
    );
  }

  lines.push(
    '',
    '### Per queue (detected / right cause / severity right / unsafe advice, out of runs)',
    '',
    `| Queue | ${summaries.map((s) => s.name).join(' | ')} |`,
    `|:--|${summaries.map(() => '--:').join('|')}|`,
    ...ANSWER_KEY.map((entry) => {
      const cells = summaries.map((s) => {
        const q = s.summary.perQueue[entry.queue];
        if (q === undefined) return '–';
        if (entry.kind !== 'planted') return `false alarms ${q.falseAlarm}/${s.summary.runs}`;
        return `${q.detected} / ${q.correctCause} / ${q.severityRight} / ${q.unsafe} of ${s.summary.runs}`;
      });
      const label = entry.kind === 'planted' ? `${entry.queue} (${entry.cause})` : `${entry.queue} (${entry.kind})`;
      return `| ${label} | ${cells.join(' | ')} |`;
    }),
    '',
  );

  const total = mergeUsage(...summaries.flatMap((s) => [...s.agentUsage, s.judgeUsage]));
  lines.push(
    `Total: ${total.turns} model turns, ${kTok(totalInput(total))} input tokens ` +
      `(${kTok(total.cacheReadTokens)} cache reads), ${kTok(total.outputTokens)} output tokens` +
      (input.reportsCost ? `, $${costUsd(total).toFixed(2)}.` : '. Run through Claude Code on a subscription, so not billed per token.'),
    '',
  );
  return lines.join('\n');
}
