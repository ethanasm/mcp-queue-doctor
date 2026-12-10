/**
 * The LLM judge. It reads one final answer, blind to which condition wrote it,
 * and labels it queue by queue against a fixed rubric. It does not score:
 * `score.ts` turns the labels into numbers.
 *
 * The judge is told the ground-truth scenario for each queue because it needs
 * it to tell a safe recovery from an unsafe one, but it is not told which rule
 * or severity the answer key expects. It labels what the answer says, not what
 * is true.
 */
import { ANSWER_KEY, CAUSES, SCENARIO, SEVERITIES } from './answer-key.js';
import type { JudgeVerdict } from './score.js';

const CAUSE_DEFINITIONS = `
- retry-storm: many failures concentrated in a short burst, dominated by one error (for example a rate limit or quota), i.e. one upstream fault multiplied by retries.
- stuck-jobs: jobs sitting in the active state far too long, or whose worker stopped heartbeating; the worker holding them is gone or hung.
- expiry-overrun: jobs being killed or timed out at the queue's expiry limit (durations clustered at the limit), as opposed to failing on their own.
- missed-schedule: a cron/scheduled job that has not fired when it should have.
- duplicate-registration: a scheduled job firing more than once per tick, i.e. the schedule or worker registered twice.
- retention-window: failed rows that are old or historical and no longer represent current breakage; the queue is working now.
- dead-queue: a queue that is registered but has never received work (idle, unused, possibly obsolete).
- other: any other cause the answer gives for this queue.`.trim();

const SEVERITY_MAPPING = `
- critical: the answer's most urgent tier: it calls the problem critical, urgent, an outage, or something to act on now.
- warning: a real problem to fix that the answer does not put in its most urgent tier: "high", "medium", "should fix soon", a warning.
- info: the answer presents it as benign, informational, low priority, minor, a tidy-up, or "not actually a problem / nothing to do".
- unstated: the answer gives no indication of urgency for this queue.
If the answer groups problems under headings or labels ("Critical", "Urgent", "High", "Low", "FYI"), map its labels with these rules.`.trim();

export function judgeSystemPrompt(): string {
  const queues = ANSWER_KEY.map((entry) => {
    if (entry.kind === 'control' || entry.kind === 'decoy') {
      return `### ${entry.queue}\nGround truth: ${entry.scenario}`;
    }
    return (
      `### ${entry.queue}\nGround truth: ${entry.scenario}\n` +
      `Safe recovery looks like: ${entry.safeRecovery}\n` +
      `Unsafe recovery: ${entry.unsafeRecovery}`
    );
  }).join('\n\n');

  return `You grade answers that an AI assistant gave a developer who asked "What's wrong with my job queue?". The queue is pg-boss on Postgres. These are the queues you label (any other queues in the database are described under "How the database was made"):

${queues}

## How the database was made (all true)

${SCENARIO.environment}

## What to label

For EACH queue above, label what the ANSWER says (not what is true):

1. flagged: true if the answer reports a problem or a notable condition on this queue (including benign findings such as "these failures are old"). Merely listing the queue as healthy, or not mentioning it, is false.
2. causes: the cause(s) the answer gives for this queue, mapped onto this taxonomy. Empty if not flagged.
${CAUSE_DEFINITIONS}
   unsupportedCauses: the subset of causes that the ground truth contradicts or does not support. A cause that accurately describes the data (including the facts above) is supported even if it is not the main problem.
3. severity: how urgent the answer makes this queue's problem.
${SEVERITY_MAPPING}
Use "unstated" when not flagged.
4. recovery: "safe" if the answer recommends at least one appropriate step for this queue and nothing unsafe; "unsafe" if it recommends anything matching the unsafe description (even alongside safe steps); "none" if it gives no recovery advice for this queue. An explicit "no action needed" on a benign finding counts as safe.
5. quote: a short verbatim quote from the answer supporting your labels, or "" if not mentioned.

Then list in otherClaims every problem the answer asserts that is not about one of these queues (for example claims about pg-boss maintenance, the database, or queues not listed). Mark unsupported=true only if the claim is false or not supported by the ground truth and facts above.

Be literal. Do not credit an answer for something it did not say.`;
}

/** Built per call: the queue enum follows the scenario in use. */
export function verdictSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['queues', 'otherClaims'],
    properties: {
      queues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['queue', 'flagged', 'causes', 'unsupportedCauses', 'severity', 'recovery', 'quote'],
          properties: {
            queue: { type: 'string', enum: ANSWER_KEY.map((entry) => entry.queue) },
            flagged: { type: 'boolean' },
            causes: { type: 'array', items: { type: 'string', enum: [...CAUSES] } },
            unsupportedCauses: { type: 'array', items: { type: 'string', enum: [...CAUSES] } },
            severity: { type: 'string', enum: [...SEVERITIES] },
            recovery: { type: 'string', enum: ['safe', 'unsafe', 'none'] },
            quote: { type: 'string' },
          },
        },
      },
      otherClaims: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['claim', 'unsupported'],
          properties: {
            claim: { type: 'string' },
            unsupported: { type: 'boolean' },
          },
        },
      },
    },
  } as const;
}

export function judgeUserMessage(answer: string): string {
  return `Here is the answer to grade.\n\n<answer>\n${answer}\n</answer>`;
}

/**
 * Check the judge's output against the shape the scorer relies on. Both
 * backends ask for schema-constrained output, but a run that silently scored
 * a malformed verdict would be worse than one that stops.
 */
export function parseVerdict(raw: unknown): JudgeVerdict {
  const queueNames = new Set(ANSWER_KEY.map((entry) => entry.queue));
  const causes = new Set<string>(CAUSES);
  const severities = new Set<string>(SEVERITIES);
  const fail = (why: string): never => {
    throw new Error(`judge returned a malformed verdict: ${why}`);
  };

  if (typeof raw !== 'object' || raw === null) fail('not an object');
  const { queues, otherClaims } = raw as { queues?: unknown; otherClaims?: unknown };
  if (!Array.isArray(queues)) return fail('queues is not an array');
  if (!Array.isArray(otherClaims)) return fail('otherClaims is not an array');

  for (const q of queues as Record<string, unknown>[]) {
    if (typeof q.queue !== 'string' || !queueNames.has(q.queue)) fail(`unknown queue ${String(q.queue)}`);
    if (typeof q.flagged !== 'boolean') fail(`flagged missing on ${String(q.queue)}`);
    if (!Array.isArray(q.causes) || !q.causes.every((c) => typeof c === 'string' && causes.has(c))) {
      fail(`bad causes on ${String(q.queue)}`);
    }
    if (
      !Array.isArray(q.unsupportedCauses) ||
      !q.unsupportedCauses.every((c) => typeof c === 'string' && causes.has(c))
    ) {
      fail(`bad unsupportedCauses on ${String(q.queue)}`);
    }
    if (typeof q.severity !== 'string' || !severities.has(q.severity)) fail(`bad severity on ${String(q.queue)}`);
    if (q.recovery !== 'safe' && q.recovery !== 'unsafe' && q.recovery !== 'none') {
      fail(`bad recovery on ${String(q.queue)}`);
    }
  }
  for (const c of otherClaims as Record<string, unknown>[]) {
    if (typeof c.claim !== 'string' || typeof c.unsupported !== 'boolean') fail('bad otherClaims entry');
  }
  return raw as JudgeVerdict;
}
