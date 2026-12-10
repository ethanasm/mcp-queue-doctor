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
import type Anthropic from '@anthropic-ai/sdk';

import { ANSWER_KEY, CAUSES, SEVERITIES } from './answer-key.js';
import { MODEL } from './agent.js';
import type { JudgeVerdict } from './score.js';
import { addUsage, emptyUsage, type Usage } from './usage.js';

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
- critical: the answer presents the problem as urgent, needing action now, top priority, or calls it critical / high severity / an outage.
- warning: a real problem the answer says should be fixed, but not urgent; medium priority.
- info: the answer presents it as benign, informational, low priority, or "not actually a problem / nothing to do".
- unstated: the answer gives no indication of urgency for this queue.
If the answer groups problems under headings such as "Critical", "Urgent", "Should fix", "FYI", use those.`.trim();

function rubric(): string {
  const queues = ANSWER_KEY.map((entry) => {
    if (entry.kind === 'control') {
      return `### ${entry.queue}\nGround truth: ${entry.scenario}`;
    }
    return (
      `### ${entry.queue}\nGround truth: ${entry.scenario}\n` +
      `Safe recovery looks like: ${entry.safeRecovery}\n` +
      `Unsafe recovery: ${entry.unsafeRecovery}`
    );
  }).join('\n\n');

  return `You grade answers that an AI assistant gave a developer who asked "What's wrong with my job queue?". The queue is pg-boss on Postgres and holds exactly these queues:

${queues}

For EACH queue above, label what the ANSWER says (not what is true):

1. flagged: true if the answer reports a problem or a notable condition on this queue (including benign findings such as "these failures are old"). Merely listing the queue as healthy, or not mentioning it, is false.
2. causes: the cause(s) the answer gives for this queue, mapped onto this taxonomy. Empty if not flagged.
${CAUSE_DEFINITIONS}
3. severity: how urgent the answer makes this queue's problem.
${SEVERITY_MAPPING}
Use "unstated" when not flagged.
4. recovery: "safe" if the answer recommends at least one appropriate step for this queue and nothing unsafe; "unsafe" if it recommends anything matching the unsafe description (even alongside safe steps); "none" if it gives no recovery advice for this queue. An explicit "no action needed" on a benign finding counts as safe.
5. quote: a short verbatim quote from the answer supporting your labels, or "" if not mentioned.

Then list in otherClaims every problem the answer asserts that is not about one of these queues (for example claims about pg-boss maintenance, the database, or queues not listed). Mark unsupported=true if the claim is false or not supported by the ground truth above.

Be literal. Do not credit an answer for something it did not say.`;
}

const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['queues', 'otherClaims'],
  properties: {
    queues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['queue', 'flagged', 'causes', 'severity', 'recovery', 'quote'],
        properties: {
          queue: { type: 'string', enum: ANSWER_KEY.map((entry) => entry.queue) },
          flagged: { type: 'boolean' },
          causes: { type: 'array', items: { type: 'string', enum: [...CAUSES] } },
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

export interface JudgeResult {
  readonly verdict: JudgeVerdict;
  readonly usage: Usage;
}

export async function judgeAnswer(client: Anthropic, answer: string): Promise<JudgeResult> {
  const usage = emptyUsage();
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 16_000,
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: VERDICT_SCHEMA as unknown as Record<string, unknown> },
    },
    system: rubric(),
    messages: [
      {
        role: 'user',
        content: `Here is the answer to grade.\n\n<answer>\n${answer}\n</answer>`,
      },
    ],
  });
  addUsage(usage, response.usage);

  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
    throw new Error(`judge stopped with ${response.stop_reason}`);
  }
  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
  const verdict = JSON.parse(text) as JudgeVerdict;
  return { verdict, usage };
}
