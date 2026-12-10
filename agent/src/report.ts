import type { ApprovalRequest, TriageStateType } from './graph.js';

/** Plain-text rendering of an approval request, for the terminal and the incident note. */
export function formatApproval(request: ApprovalRequest): string {
  const lines = [
    `Incident ${request.incidentId}  [${request.finding.severity}] ${request.finding.rule}`,
    `  ${request.finding.title}`,
    '',
    'Assessment:',
    `  ${request.assessment}`,
  ];
  if (request.humanSteps.length > 0) {
    lines.push('', 'Human steps (no tool can do these):');
    for (const step of request.humanSteps) lines.push(`  - ${step}`);
  }
  lines.push(
    '',
    `Proposed: ${request.proposal.action} on ${request.proposal.queue} (${request.proposal.jobIds.length} job(s))`,
    `  Why: ${request.proposal.rationale}`,
    `  Risks: ${request.proposal.risks}`,
  );
  if (request.note !== undefined) lines.push('', `NOTE: ${request.note}`);
  lines.push(
    '',
    'Exact change, as previewed by the server (nothing has changed yet):',
    ...request.serverPreview.split('\n').map((line) => `  ${line}`),
    '',
    `Approve:  npm run triage -- approve ${request.incidentId}`,
    `Reject:   npm run triage -- reject ${request.incidentId} --note "why"`,
  );
  return lines.join('\n');
}

/** The incident note: what was found, what was proposed, what a human decided, what happened. */
export function renderIncident(state: TriageStateType, approval: ApprovalRequest | null): string {
  const { finding, analysis, proposal, outcome } = state;
  const lines = [
    `# Incident ${state.incidentId}`,
    '',
    `- Rule: \`${finding.rule}\` (${finding.severity})`,
    `- Queue: ${finding.queue ?? '(all)'}`,
    `- Finding: ${finding.title}`,
    `- Status: ${outcome?.status ?? (approval === null ? 'in progress' : 'awaiting approval')}`,
    '',
    '## Finding',
    '',
    finding.explanation,
    '',
  ];
  if (analysis !== null) {
    lines.push('## Assessment', '', analysis.assessment, '');
    if (analysis.humanSteps.length > 0) {
      lines.push('## Human steps', '', ...analysis.humanSteps.map((step) => `- ${step}`), '');
    }
    lines.push(
      '## Evidence gathered',
      '',
      ...analysis.toolCalls.map((call) => `- \`${call.name}\` ${JSON.stringify(call.args)}`),
      '',
    );
  }
  if (proposal !== null) {
    lines.push(
      '## Proposal',
      '',
      `- Action: \`${proposal.action}\`${proposal.queue === null ? '' : ` on \`${proposal.queue}\``}`,
      ...(proposal.jobIds.length > 0 ? [`- Jobs: ${proposal.jobIds.join(', ')}`] : []),
      `- Rationale: ${proposal.rationale}`,
      `- Risks: ${proposal.risks}`,
      '',
    );
  }
  if (state.validationNote !== null) lines.push(`> ${state.validationNote}`, '');
  if (approval !== null) {
    lines.push('## Awaiting approval', '', '```', approval.serverPreview, '```', '');
  }
  if (state.decision !== null) {
    lines.push(
      '## Decision',
      '',
      `${state.decision.decision} by ${state.decision.by}${state.decision.note ? `: ${state.decision.note}` : ''}`,
      '',
    );
  }
  if (outcome !== null) {
    lines.push('## Outcome', '', `**${outcome.status}**: ${outcome.detail}`, '');
    if (outcome.changed !== undefined && outcome.changed.length > 0) {
      lines.push(`Changed jobs: ${outcome.changed.join(', ')}`, '');
    }
  }
  return lines.join('\n');
}
