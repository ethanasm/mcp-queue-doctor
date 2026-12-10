/**
 * Backend 1: the Claude API, through `@anthropic-ai/sdk`. The eval owns the
 * agent loop and connects to each condition's MCP server itself.
 *
 * Needs a funded ANTHROPIC_API_KEY (or another credential the SDK resolves).
 * Runs are billed per token, so this backend reports dollars.
 */
import Anthropic from '@anthropic-ai/sdk';

import {
  EFFORT,
  MAX_TURNS,
  MODEL,
  QUESTION,
  SYSTEM_PROMPT,
  type AgentRun,
  type Backend,
  type ToolCallRecord,
} from '../agent.js';
import { connectCondition } from '../conditions.js';
import { judgeSystemPrompt, judgeUserMessage, parseVerdict, verdictSchema } from '../judge.js';
import { emptyUsage, type Usage } from '../usage.js';

function addUsage(total: Usage, usage: Anthropic.Usage): void {
  total.turns += 1;
  total.inputTokens += usage.input_tokens;
  total.outputTokens += usage.output_tokens;
  total.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
  total.cacheWriteTokens += usage.cache_creation_input_tokens ?? 0;
}

/**
 * Whether the API is usable right now: one tiny request on the cheapest
 * model. A key that exists but has no credit fails here rather than after a
 * paid-for agent run.
 */
export async function apiIsUsable(): Promise<{ ok: boolean; reason: string }> {
  if (!process.env.ANTHROPIC_API_KEY) return { ok: false, reason: 'ANTHROPIC_API_KEY is not set' };
  try {
    await new Anthropic().messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with: ok' }],
    });
    return { ok: true, reason: 'API key works' };
  } catch (err) {
    return { ok: false, reason: (err as Error).message.split('\n')[0] ?? 'API request failed' };
  }
}

export function apiBackend(): Backend {
  const client = new Anthropic();

  return {
    name: 'api',
    reportsCost: true,

    async runAgent(conditionName, spec, trial): Promise<AgentRun> {
      const startedAt = Date.now();
      const condition = await connectCondition(conditionName, spec);
      const usage = emptyUsage();
      const toolCalls: ToolCallRecord[] = [];
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content: QUESTION }];
      let answer = '';
      let stopReason: string | null = null;
      let hitTurnCap = true;

      try {
        for (let i = 0; i < MAX_TURNS; i++) {
          // No server-side refusal fallback on purpose: a silent switch to
          // another model mid-run would measure the wrong model. A refusal is
          // recorded as the run's outcome instead.
          const response = await client.messages.create({
            model: MODEL,
            max_tokens: 16_000,
            output_config: { effort: EFFORT },
            cache_control: { type: 'ephemeral' },
            system: SYSTEM_PROMPT + condition.systemAddendum,
            tools: condition.tools,
            messages,
          });
          addUsage(usage, response.usage);
          stopReason = response.stop_reason;
          // Thinking blocks go back unchanged, as the API requires.
          messages.push({ role: 'assistant', content: response.content });

          const text = response.content
            .filter((block): block is Anthropic.TextBlock => block.type === 'text')
            .map((block) => block.text)
            .join('\n')
            .trim();
          if (text !== '') answer = text;

          if (response.stop_reason !== 'tool_use') {
            hitTurnCap = false;
            break;
          }

          const uses = response.content.filter(
            (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
          );
          const results = await Promise.all(
            uses.map(async (use) => {
              const result = await condition.call(use.name, use.input);
              toolCalls.push({ name: use.name, input: use.input, isError: result.isError });
              return {
                type: 'tool_result' as const,
                tool_use_id: use.id,
                content: result.text,
                ...(result.isError ? { is_error: true } : {}),
              };
            }),
          );
          // All results for one turn go back in a single user message.
          messages.push({ role: 'user', content: results });
        }
      } finally {
        await condition.close();
      }

      return {
        condition: conditionName,
        trial,
        backend: 'api',
        answer,
        stopReason,
        hitTurnCap,
        toolCalls,
        usage,
        sideUsage: {},
        elapsedMs: Date.now() - startedAt,
        transcript: messages,
      };
    },

    async judge(answer) {
      const usage = emptyUsage();
      const response = await client.messages.create({
        model: MODEL,
        max_tokens: 16_000,
        output_config: {
          effort: EFFORT,
          format: { type: 'json_schema', schema: verdictSchema() as unknown as Record<string, unknown> },
        },
        system: judgeSystemPrompt(),
        messages: [{ role: 'user', content: judgeUserMessage(answer) }],
      });
      addUsage(usage, response.usage);
      if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
        throw new Error(`judge stopped with ${response.stop_reason}`);
      }
      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('');
      return { verdict: parseVerdict(JSON.parse(text)), usage };
    },
  };
}
