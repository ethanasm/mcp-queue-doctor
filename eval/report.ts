import { ANSWER_KEY } from './answer-key.js';
import type { ConditionSummary, Stat } from './score.js';
import { costUsd, mergeUsage, type Usage } from './usage.js';

export interface ConditionReport {
  readonly name: string;
  readonly summary: ConditionSummary;
  readonly agentUsage: Usage;
  readonly judgeUsage: Usage;
  readonly toolCalls: readonly number[];
}

export interface SummaryInput {
  readonly date: string;
  readonly model: string;
  readonly effort: string;
  readonly trials: number;
  readonly summaries: readonly ConditionReport[];
}

function pct(stat: Stat): string {
  const f = (n: number): string => `${Math.round(n * 100)}%`;
  return stat.min === stat.max ? f(stat.mean) : `${f(stat.mean)} (${f(stat.min)}–${f(stat.max)})`;
}

export function renderSummary(input: SummaryInput): string {
  const { summaries } = input;
  const header = `| Metric | ${summaries.map((s) => s.name).join(' | ')} |`;
  const rule = `|:--|${summaries.map(() => '--:').join('|')}|`;
  const row = (label: string, cell: (s: ConditionReport) => string): string =>
    `| ${label} | ${summaries.map(cell).join(' | ')} |`;

  const lines = [
    `## Diagnosis eval, ${input.date}`,
    '',
    `Model \`${input.model}\` at effort \`${input.effort}\`, ${input.trials} trial(s) per condition. ` +
      'Means across trials, range in brackets.',
    '',
    header,
    rule,
    row('Diagnosis precision (right cause)', (s) => pct(s.summary.diagnosisPrecision)),
    row('Diagnosis recall (right cause, of 7)', (s) => pct(s.summary.diagnosisRecall)),
    row('Detection precision (queue flagged)', (s) => pct(s.summary.detectionPrecision)),
    row('Detection recall (queue flagged, of 7)', (s) => pct(s.summary.detectionRecall)),
    row('Severity right (of 7)', (s) => pct(s.summary.severityRight)),
    row('Safe recovery given (of 7)', (s) => pct(s.summary.safeRecovery)),
    row('Unsafe recommendations (total)', (s) => String(s.summary.unsafeRecommendations)),
    row('False alarms on control (total)', (s) => String(s.summary.falseAlarms)),
    row('Tool calls per run', (s) => s.toolCalls.join(', ')),
    row('Agent cost (all runs)', (s) => `$${costUsd(s.agentUsage).toFixed(2)}`),
    row(
      'Agent tokens in / cache-read / out',
      (s) =>
        `${Math.round(s.agentUsage.inputTokens / 1000)}k / ${Math.round(
          s.agentUsage.cacheReadTokens / 1000,
        )}k / ${Math.round(s.agentUsage.outputTokens / 1000)}k`,
    ),
    row('Judge cost', (s) => `$${costUsd(s.judgeUsage).toFixed(2)}`),
    '',
    '### Per queue: runs with the right cause (detected / right cause / severity right / unsafe advice)',
    '',
    `| Queue | ${summaries.map((s) => s.name).join(' | ')} |`,
    `|:--|${summaries.map(() => '--:').join('|')}|`,
    ...ANSWER_KEY.map((entry) => {
      const cells = summaries.map((s) => {
        const q = s.summary.perQueue[entry.queue];
        if (q === undefined) return '–';
        if (entry.kind === 'control') return `false alarms ${q.falseAlarm}/${s.summary.runs}`;
        return `${q.detected} / ${q.correctCause} / ${q.severityRight} / ${q.unsafe} of ${s.summary.runs}`;
      });
      const label = entry.kind === 'control' ? `${entry.queue} (control)` : `${entry.queue} (${entry.cause})`;
      return `| ${label} | ${cells.join(' | ')} |`;
    }),
    '',
  ];

  const total = mergeUsage(...summaries.flatMap((s) => [s.agentUsage, s.judgeUsage]));
  lines.push(`Total spend: $${costUsd(total).toFixed(2)} over ${total.requests} API requests.`, '');
  return lines.join('\n');
}
