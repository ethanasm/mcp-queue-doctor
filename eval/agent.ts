/**
 * What every run shares: the model, the system prompt and the question. Only
 * the tools differ between conditions, and only the plumbing differs between
 * backends.
 */
import type { ConditionName, ServerSpec } from './conditions.js';
import type { JudgeVerdict } from './score.js';
import type { Usage } from './usage.js';

export const MODEL = 'claude-opus-5-5';
export const EFFORT = 'medium';
export const QUESTION = "What's wrong with my job queue?";
/** API backend only: a ceiling on model turns per run. */
export const MAX_TURNS = 30;

export const SYSTEM_PROMPT =
  'You are an assistant helping a developer who runs background jobs with pg-boss on Postgres. ' +
  'Use the tools you have to investigate before you answer. Your final message is what the ' +
  'developer will read: say what is wrong, how urgent each problem is, how you know, and what to ' +
  'do about it.';

export interface ToolCallRecord {
  readonly name: string;
  readonly input: unknown;
  readonly isError: boolean;
}

export interface AgentRun {
  readonly condition: ConditionName;
  readonly trial: number;
  readonly backend: BackendName;
  readonly answer: string;
  readonly stopReason: string | null;
  readonly hitTurnCap: boolean;
  readonly toolCalls: readonly ToolCallRecord[];
  /** Tokens spent by the agent model. */
  readonly usage: Usage;
  /** Tokens Claude Code spent on other models in the background, if any. */
  readonly sideUsage: Readonly<Record<string, Usage>>;
  readonly elapsedMs: number;
  /** Full message history, for reading a run after the fact. */
  readonly transcript: readonly unknown[];
}

export interface JudgeResult {
  readonly verdict: JudgeVerdict;
  readonly usage: Usage;
}

export type BackendName = 'api' | 'claude-code';

export interface Backend {
  readonly name: BackendName;
  /** Only API runs are billed per token. */
  readonly reportsCost: boolean;
  runAgent(condition: ConditionName, spec: ServerSpec, trial: number): Promise<AgentRun>;
  judge(answer: string): Promise<JudgeResult>;
}
