/**
 * Shapes shared by the graph, the queue client and the analyst.
 *
 * The queue client and the analyst are interfaces so the graph can be tested
 * with fakes: no database, no MCP server, no model call.
 */

export type Severity = 'critical' | 'warning' | 'info';

/** A finding as `diagnose` returns it. Only the fields the agent reads are typed. */
export interface Finding {
  readonly rule: string;
  readonly severity: Severity;
  readonly title: string;
  readonly queue: string | null;
  readonly explanation: string;
  readonly evidence: Record<string, unknown>;
  readonly recovery: readonly { action: string; safety: string; command?: string }[];
}

export type WriteToolName = 'retry_job' | 'cancel_job';
export type ProposedAction = WriteToolName | 'none';

/** What the analyst recommends. At most one write, never executed by the analyst. */
export interface Proposal {
  readonly action: ProposedAction;
  readonly queue: string | null;
  readonly jobIds: readonly string[];
  readonly rationale: string;
  readonly risks: string;
}

export interface Analysis {
  /** What is wrong and why, in the analyst's words, grounded in tool results. */
  readonly assessment: string;
  /** Things a human should do that no write tool can (fix code, raise expiry, wait for a quota). */
  readonly humanSteps: readonly string[];
  readonly proposal: Proposal;
  /** Every read tool call the analyst made, for the incident record. */
  readonly toolCalls: readonly { name: string; args: Record<string, unknown> }[];
  /** Job ids that appeared in tool results. A proposal may only name these. */
  readonly evidenceJobIds: readonly string[];
}

/** The server's own answer to a write tool call. */
export interface WriteResponse {
  readonly status: string;
  readonly message?: string;
  readonly plan?: {
    readonly action: string;
    readonly queue: string;
    readonly expectedChanges: number;
    readonly willChange: readonly { id: string; state: string }[];
    readonly willSkip: readonly { id: string; reason: string | null }[];
    readonly notFound: readonly string[];
    readonly target: Record<string, string>;
    readonly summary: string;
    readonly effect: string;
    readonly warnings: readonly string[];
  };
  readonly confirmation?: { readonly confirmationToken: string; readonly expiresAt: string };
  readonly changed?: readonly string[];
  readonly reason?: string;
  readonly alternatives?: readonly string[];
  readonly details?: unknown;
}

export interface ReadTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/** The agent's only door to the queue: an MCP client over mcp-queue-doctor. */
export interface QueueTools {
  diagnose(): Promise<{ findings: Finding[]; [key: string]: unknown }>;
  /** Read-only tools, for the analyst. Never includes a write tool. */
  readTools(): Promise<ReadTool[]>;
  callRead(name: string, args: Record<string, unknown>): Promise<string>;
  /** First call of the confirmation protocol: returns the plan and a token. Changes nothing. */
  preview(tool: WriteToolName, queue: string, jobIds: readonly string[]): Promise<WriteResponse>;
  /** Second call: executes the previewed plan. Only the graph's execute node calls this. */
  confirm(
    tool: WriteToolName,
    queue: string,
    jobIds: readonly string[],
    token: string,
  ): Promise<WriteResponse>;
}

export interface Analyst {
  analyse(finding: Finding, tools: QueueTools): Promise<Analysis>;
}

/** What a human sends back to resume a parked incident. */
export interface ApprovalDecision {
  readonly decision: 'approve' | 'reject';
  readonly by: string;
  readonly note?: string;
}
