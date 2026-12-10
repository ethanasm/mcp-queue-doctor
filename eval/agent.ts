/**
 * One agent run: the same model, system prompt and question in both
 * conditions; only the tools differ.
 */
import type Anthropic from '@anthropic-ai/sdk';

import type { Condition } from './conditions.js';
import { addUsage, emptyUsage, type Usage } from './usage.js';

export const MODEL = 'claude-opus-5-5';
export const EFFORT = 'medium';
export const QUESTION = "What's wrong with my job queue?";
export const MAX_REQUESTS = 30;

export const SYSTEM_PROMPT =
  'You are an assistant helping a developer who runs background jobs with pg-boss on Postgres. ' +
  'Use the tools you have to investigate before you answer. Your final message is what the ' +
  'developer will read: say what is wrong, how urgent each problem is, how you know, and what to ' +
  'do about it.';

export interface ToolCallRecord {
  readonly name: string;
  readonly input: unknown;
  readonly isError: boolean;
  readonly resultChars: number;
}

export interface AgentRun {
  readonly condition: string;
  readonly trial: number;
  readonly answer: string;
  readonly stopReason: string | null;
  readonly hitRequestCap: boolean;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly usage: Usage;
  readonly elapsedMs: number;
  /** Full message history, for reading a run after the fact. */
  readonly transcript: readonly Anthropic.MessageParam[];
}

export async function runAgent(
  client: Anthropic,
  condition: Condition,
  trial: number,
): Promise<AgentRun> {
  const startedAt = Date.now();
  const usage = emptyUsage();
  const toolCalls: ToolCallRecord[] = [];
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: QUESTION }];
  let answer = '';
  let stopReason: string | null = null;
  let hitRequestCap = true;

  for (let i = 0; i < MAX_REQUESTS; i++) {
    // No server-side refusal fallback on purpose: a silent switch to another
    // model mid-run would make the run measure the wrong model. A refusal is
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
    // Thinking blocks are passed back unchanged, as the API requires.
    messages.push({ role: 'assistant', content: response.content });

    const text = response.content
      .filter((block): block is Anthropic.TextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text !== '') answer = text;

    if (response.stop_reason !== 'tool_use') {
      hitRequestCap = false;
      break;
    }

    const uses = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
    );
    const results = await Promise.all(
      uses.map(async (use) => {
        const result = await condition.call(use.name, use.input);
        toolCalls.push({
          name: use.name,
          input: use.input,
          isError: result.isError,
          resultChars: result.text.length,
        });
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

  return {
    condition: condition.name,
    trial,
    answer,
    stopReason,
    hitRequestCap,
    toolCalls,
    usage,
    elapsedMs: Date.now() - startedAt,
    transcript: messages,
  };
}
