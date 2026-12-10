import { Annotation, END, START, StateGraph, interrupt, type BaseCheckpointSaver } from '@langchain/langgraph';

import type {
  Analysis,
  Analyst,
  ApprovalDecision,
  Finding,
  Proposal,
  QueueTools,
  WriteResponse,
} from './types.js';

/**
 * One incident = one graph thread.
 *
 *   analyse ─► validate ─┬─► preview ─┬─► approval ◄──┐
 *                        │            │      │        │ plan moved: ask again
 *                        │            │      ▼        │
 *                        │            │   execute ────┘
 *                        ▼            ▼      │
 *                      report ◄──────────────┘
 *
 * The model only runs in `analyse`, with read tools. Everything after it is
 * code. `approval` is the only way to reach `execute`, and it stops the graph
 * with `interrupt()`: the thread is checkpointed and the process can exit.
 * A human resumes it later, from any process, with approve or reject.
 */

export const MAX_JOBS_PER_PROPOSAL = 50;
/** How many times the plan may move under an approval before the agent gives up. */
export const MAX_APPROVAL_ROUNDS = 3;

export type OutcomeStatus =
  | 'executed'
  | 'declined'
  | 'no_action'
  | 'not_executed'
  | 'failed';

export interface Outcome {
  readonly status: OutcomeStatus;
  readonly detail: string;
  readonly changed?: readonly string[];
}

/** What the human sees at the approval interrupt. */
export interface ApprovalRequest {
  readonly incidentId: string;
  readonly finding: { rule: string; severity: string; title: string; queue: string | null };
  readonly assessment: string;
  readonly humanSteps: readonly string[];
  readonly proposal: Proposal;
  /** The server's own preview, verbatim. This is what gets executed, or nothing. */
  readonly serverPreview: string;
  readonly round: number;
  readonly note?: string;
}

/** Preview without its token: a token is useless once this process exits, so it is never persisted. */
export type StoredPreview = Omit<WriteResponse, 'confirmation'>;

export const TriageState = Annotation.Root({
  incidentId: Annotation<string>(),
  finding: Annotation<Finding>(),
  analysis: Annotation<Analysis | null>({ reducer: (_a, b) => b, default: () => null }),
  proposal: Annotation<Proposal | null>({ reducer: (_a, b) => b, default: () => null }),
  validationNote: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  preview: Annotation<StoredPreview | null>({ reducer: (_a, b) => b, default: () => null }),
  round: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  approvalNote: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  decision: Annotation<ApprovalDecision | null>({ reducer: (_a, b) => b, default: () => null }),
  outcome: Annotation<Outcome | null>({ reducer: (_a, b) => b, default: () => null }),
});

export type TriageStateType = typeof TriageState.State;

export interface TriageDeps {
  readonly queue: QueueTools;
  readonly analyst: Analyst;
}

/**
 * Deterministic checks on what the model proposed. A proposal that fails is
 * downgraded to "no action" with the reason recorded; it never reaches the
 * server, let alone a human.
 */
export function validateProposal(
  proposal: Proposal,
  finding: Finding,
  evidenceJobIds: readonly string[],
): { proposal: Proposal; note: string | null } {
  if (proposal.action === 'none') return { proposal, note: null };

  const none = (note: string): { proposal: Proposal; note: string } => ({
    proposal: { ...proposal, action: 'none', queue: null, jobIds: [] },
    note: `Proposal to ${proposal.action} was dropped: ${note}`,
  });

  if (proposal.queue === null || proposal.queue === '') return none('it named no queue.');
  if (finding.queue !== null && proposal.queue !== finding.queue) {
    return none(`it targets queue '${proposal.queue}' but the finding is about '${finding.queue}'.`);
  }
  const ids = [...new Set(proposal.jobIds)];
  if (ids.length === 0) return none('it named no job ids.');
  if (ids.length > MAX_JOBS_PER_PROPOSAL) {
    return none(`it named ${ids.length} jobs; the limit is ${MAX_JOBS_PER_PROPOSAL}.`);
  }
  const seen = new Set(evidenceJobIds);
  const unseen = ids.filter((id) => !seen.has(id));
  if (unseen.length > 0) {
    return none(`it named job ids that never appeared in any tool result: ${unseen.join(', ')}.`);
  }
  return { proposal: { ...proposal, jobIds: ids }, note: null };
}

/** What makes two previews "the same change": action, queue, target, and the exact rows. */
export function planSignature(preview: StoredPreview | WriteResponse | null): string {
  const plan = preview?.plan;
  if (plan === undefined) return 'none';
  return JSON.stringify({
    action: plan.action,
    queue: plan.queue,
    target: plan.target,
    change: plan.willChange.map((job) => job.id).sort(),
  });
}

function stripToken(response: WriteResponse): StoredPreview {
  // The token is a bearer credential for one write: keep it out of the
  // checkpoint and out of anything the model or a report can see.
  const rest: { -readonly [K in keyof WriteResponse]: WriteResponse[K] } = { ...response };
  delete rest.confirmation;
  return rest;
}

function describePreview(preview: StoredPreview): string {
  return typeof preview.message === 'string' ? preview.message : (preview.plan?.summary ?? preview.status);
}

export function buildTriageGraph(deps: TriageDeps, checkpointer: BaseCheckpointSaver) {
  const { queue, analyst } = deps;

  const analyse = async (state: TriageStateType) => ({
    analysis: await analyst.analyse(state.finding, queue),
  });

  const validate = (state: TriageStateType) => {
    const analysis = state.analysis!;
    const { proposal, note } = validateProposal(analysis.proposal, state.finding, analysis.evidenceJobIds);
    return { proposal, validationNote: note };
  };

  const preview = async (state: TriageStateType) => {
    const proposal = state.proposal!;
    if (proposal.action === 'none') return {};
    const response = await queue.preview(proposal.action, proposal.queue!, proposal.jobIds);
    if (response.status === 'confirmation_required') return { preview: stripToken(response), round: 1 };
    return {
      preview: stripToken(response),
      outcome: {
        status: response.status === 'nothing_to_do' ? 'no_action' : 'not_executed',
        detail:
          `The server answered "${response.status}" to the preview, so there is nothing to approve. ` +
          (response.reason ?? response.message ?? ''),
      } satisfies Outcome,
    };
  };

  const approval = (state: TriageStateType) => {
    const request: ApprovalRequest = {
      incidentId: state.incidentId,
      finding: {
        rule: state.finding.rule,
        severity: state.finding.severity,
        title: state.finding.title,
        queue: state.finding.queue,
      },
      assessment: state.analysis!.assessment,
      humanSteps: state.analysis!.humanSteps,
      proposal: state.proposal!,
      serverPreview: describePreview(state.preview!),
      round: state.round,
      ...(state.approvalNote === null ? {} : { note: state.approvalNote }),
    };
    // Everything above is recomputed on resume, so nothing before this line
    // may have side effects.
    const decision = interrupt<ApprovalRequest, ApprovalDecision>(request);
    return { decision };
  };

  const execute = async (state: TriageStateType) => {
    const proposal = state.proposal!;
    // The server that issued the approved preview may be long gone, and with
    // it the token. Ask again, and execute only if the fresh plan is exactly
    // the one the human approved.
    const fresh = await queue.preview(proposal.action as 'retry_job' | 'cancel_job', proposal.queue!, proposal.jobIds);

    if (fresh.status !== 'confirmation_required' || fresh.confirmation === undefined) {
      return {
        outcome: {
          status: fresh.status === 'nothing_to_do' ? 'no_action' : 'not_executed',
          detail: `Approved, but the queue no longer matches: the server now answers "${fresh.status}". Nothing was changed. ${fresh.message ?? ''}`.trim(),
        } satisfies Outcome,
      };
    }

    if (planSignature(fresh) !== planSignature(state.preview)) {
      if (state.round >= MAX_APPROVAL_ROUNDS) {
        return {
          outcome: {
            status: 'not_executed',
            detail: `The plan kept changing under approval (${state.round} rounds). Nothing was changed.`,
          } satisfies Outcome,
        };
      }
      return {
        preview: stripToken(fresh),
        round: state.round + 1,
        decision: null,
        approvalNote:
          'The queue changed after you approved, so the approved plan no longer matches. Nothing was changed. ' +
          'This is the new plan; approve or reject it.',
      };
    }

    const result = await queue.confirm(
      proposal.action as 'retry_job' | 'cancel_job',
      proposal.queue!,
      proposal.jobIds,
      fresh.confirmation.confirmationToken,
    );
    if (result.status === 'executed') {
      return {
        outcome: {
          status: 'executed',
          detail: `Executed after approval by ${state.decision?.by ?? 'unknown'}.`,
          changed: result.changed ?? [],
        } satisfies Outcome,
      };
    }
    return {
      outcome: {
        status: result.status === 'aborted' ? 'not_executed' : 'failed',
        detail: `The server did not execute: ${result.status}. ${result.message ?? ''}`.trim(),
      } satisfies Outcome,
    };
  };

  const report = (state: TriageStateType) => {
    if (state.outcome !== null) return {};
    if (state.decision?.decision === 'reject') {
      return {
        outcome: {
          status: 'declined',
          detail: `Rejected by ${state.decision.by}${state.decision.note ? `: ${state.decision.note}` : ''}. Nothing was changed.`,
        } satisfies Outcome,
      };
    }
    return {
      outcome: {
        status: 'no_action',
        detail: state.validationNote ?? 'The analyst recommended no queue write.',
      } satisfies Outcome,
    };
  };

  return new StateGraph(TriageState)
    .addNode('analyse', analyse)
    .addNode('validate', validate)
    .addNode('server_preview', preview)
    .addNode('approval', approval)
    .addNode('execute', execute)
    .addNode('report', report)
    .addEdge(START, 'analyse')
    .addEdge('analyse', 'validate')
    .addConditionalEdges('validate', (s) => (s.proposal?.action === 'none' ? 'report' : 'server_preview'), [
      'report',
      'server_preview',
    ])
    .addConditionalEdges('server_preview', (s) => (s.outcome === null && s.preview !== null ? 'approval' : 'report'), [
      'approval',
      'report',
    ])
    .addConditionalEdges('approval', (s) => (s.decision?.decision === 'approve' ? 'execute' : 'report'), [
      'execute',
      'report',
    ])
    .addConditionalEdges('execute', (s) => (s.outcome === null ? 'approval' : 'report'), ['approval', 'report'])
    .addEdge('report', END)
    .compile({ checkpointer });
}

export type TriageGraph = ReturnType<typeof buildTriageGraph>;
