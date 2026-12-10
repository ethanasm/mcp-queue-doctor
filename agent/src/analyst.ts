import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

import type { Analysis, Analyst, Finding, QueueTools } from './types.js';

/**
 * The model's part of the job: read the evidence, decide what is wrong, and
 * recommend at most one write. It is given the read-only tools and nothing
 * else. Its recommendation is data the graph validates and previews; it has no
 * way to execute anything.
 */

export const SYSTEM_PROMPT = `You are the on-call triage engineer for background job queues (pg-boss or graphile-worker), working through mcp-queue-doctor.

You are given one finding from the diagnosis engine. Investigate it with the read-only tools, then recommend what to do.

What you can recommend:
- "retry_job": give specific failed jobs one more attempt.
- "cancel_job": stop specific unfinished jobs from running. On pg-boss that is jobs in created, retry or active state (an active job is marked cancelled, but a worker still running it is not stopped). On graphile-worker it marks unlocked jobs permanently failed.
- "none": no queue write. This is often the right answer.
Pausing a queue is not available on either backend, so never recommend it; if stopping work is what is needed, say so as a human step.

Your recommendation is only a proposal. A human reviews the exact change before anything happens, and you cannot execute it yourself.

How to decide:
- Treat the finding's recovery steps as the starting point. A step marked "dangerous" describes something not to do yet.
- Only recommend a retry when the cause is transient and has passed. Retrying jobs whose cause is still present (an upstream still rate limiting, a revoked credential, a code bug, a job killed by an expiry it will hit again) just produces the same failures again and burns retry budget. In those cases recommend "none" and put the real fix in humanSteps.
- Only recommend cancelling jobs when running them would do harm or is pointless, and say why.
- Name job ids only from tool results you have actually read. Never invent or guess an id. Keep the set small and deliberate; prefer a sample you have inspected over a sweep.
- Ground every claim in what the tools returned. If the evidence is not enough to justify a write, recommend "none".

Be efficient: a few targeted tool calls are better than many. When you are done, answer in the required JSON format.
- assessment: what is wrong and why, citing evidence, in a short paragraph.
- humanSteps: concrete actions for a person that no write tool can do (may be empty).
- proposal.action / queue / jobIds: the single write you recommend, or "none" with an empty queue and no ids.
- proposal.rationale: why this action, and why not the obvious alternatives.
- proposal.risks: what could go wrong if a human approves it.`;

export const ANALYSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['assessment', 'humanSteps', 'proposal'],
  properties: {
    assessment: { type: 'string' },
    humanSteps: { type: 'array', items: { type: 'string' } },
    proposal: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'queue', 'jobIds', 'rationale', 'risks'],
      properties: {
        action: { type: 'string', enum: ['retry_job', 'cancel_job', 'none'] },
        queue: { type: 'string' },
        jobIds: { type: 'array', items: { type: 'string' } },
        rationale: { type: 'string' },
        risks: { type: 'string' },
      },
    },
  },
} as const;

export const AnalysisOutput = z.object({
  assessment: z.string(),
  humanSteps: z.array(z.string()),
  proposal: z.object({
    action: z.enum(['retry_job', 'cancel_job', 'none']),
    queue: z.string(),
    jobIds: z.array(z.string()),
    rationale: z.string(),
    risks: z.string(),
  }),
});

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Every job id that appeared in a tool result: UUIDs anywhere, plus the value
 * of any `id`/`jobId` field. The graph refuses a proposal naming anything else.
 */
export function extractJobIds(text: string): string[] {
  const ids = new Set<string>(text.match(UUID_RE) ?? []);
  const visit = (value: unknown, key: string | null): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key === 'jobIds' ? 'id' : null);
    } else if (value !== null && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    } else if ((key === 'id' || key === 'jobId') && (typeof value === 'string' || typeof value === 'number')) {
      ids.add(String(value));
    }
  };
  try {
    visit(JSON.parse(text), null);
  } catch {
    /* not JSON; the UUID scan is enough */
  }
  return [...ids];
}

export function findingPrompt(finding: Finding, now: Date = new Date()): string {
  return (
    `Current time: ${now.toISOString()} (UTC; job timestamps are UTC too).\n\n` +
    `Finding to triage:\n\n${JSON.stringify(finding, null, 2)}\n\nInvestigate it and recommend what to do.`
  );
}

/** Map the model's structured answer onto an Analysis. Shared by both analyst backends. */
export function toAnalysis(
  output: z.infer<typeof AnalysisOutput>,
  toolCalls: Analysis['toolCalls'],
  evidence: Iterable<string>,
): Analysis {
  return {
    assessment: output.assessment,
    humanSteps: output.humanSteps,
    proposal: {
      action: output.proposal.action,
      queue: output.proposal.queue === '' ? null : output.proposal.queue,
      jobIds: output.proposal.jobIds,
      rationale: output.proposal.rationale,
      risks: output.proposal.risks,
    },
    toolCalls,
    evidenceJobIds: [...evidence],
  };
}

export interface ClaudeAnalystOptions {
  readonly model: string;
  readonly effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Model turns before the analyst must answer. */
  readonly maxTurns: number;
  readonly client?: Anthropic;
}

export class ClaudeAnalyst implements Analyst {
  readonly #client: Anthropic;
  readonly #options: ClaudeAnalystOptions;

  constructor(options: ClaudeAnalystOptions) {
    this.#options = options;
    this.#client = options.client ?? new Anthropic();
  }

  async analyse(finding: Finding, queue: QueueTools): Promise<Analysis> {
    const readTools = await queue.readTools();
    const tools: Anthropic.Beta.BetaTool[] = readTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    }));

    const toolCalls: { name: string; args: Record<string, unknown> }[] = [];
    const evidence = new Set<string>(extractJobIds(JSON.stringify(finding)));
    const messages: Anthropic.Beta.BetaMessageParam[] = [
      {
        role: 'user',
        content: findingPrompt(finding),
      },
    ];

    for (let turn = 1; ; turn++) {
      const response = await this.#client.beta.messages.create({
        model: this.#options.model,
        max_tokens: 16000,
        // Server-side fallback on a safety refusal, routed by category.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        tools,
        output_config: {
          effort: this.#options.effort,
          format: { type: 'json_schema', schema: ANALYSIS_SCHEMA },
        },
        messages,
      });

      if (response.stop_reason === 'refusal') {
        throw new Error(`The model declined to analyse this finding (${response.stop_details?.category ?? 'no category'}).`);
      }
      if (response.stop_reason === 'max_tokens') {
        throw new Error('The analysis ran out of output tokens before answering.');
      }

      // Pass every block back unchanged, thinking included.
      messages.push({ role: 'assistant', content: response.content });

      const toolUses = response.content.filter(
        (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === 'tool_use',
      );

      if (toolUses.length === 0) {
        const text = response.content
          .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
          .map((block) => block.text)
          .join('');
        return toAnalysis(AnalysisOutput.parse(JSON.parse(text)), toolCalls, evidence);
      }

      if (turn > this.#options.maxTurns + 2) {
        throw new Error(`The analyst kept calling tools past its budget of ${this.#options.maxTurns} turns.`);
      }
      const exhausted = turn >= this.#options.maxTurns;
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
        toolUses.map(async (use) => {
          if (exhausted) {
            return {
              type: 'tool_result' as const,
              tool_use_id: use.id,
              is_error: true,
              content: 'Investigation budget used up. Give your final answer now from what you have.',
            };
          }
          const args = (use.input ?? {}) as Record<string, unknown>;
          toolCalls.push({ name: use.name, args });
          try {
            const text = await queue.callRead(use.name, args);
            for (const id of extractJobIds(text)) evidence.add(id);
            return { type: 'tool_result' as const, tool_use_id: use.id, content: text };
          } catch (err) {
            return {
              type: 'tool_result' as const,
              tool_use_id: use.id,
              is_error: true,
              content: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );
      messages.push({ role: 'user', content: results });
    }
  }
}
