/**
 * Coarse classification of a failure message.
 *
 * The class changes the advice, which is the point: the correct response to a
 * storm of 429s (stop enqueuing, wait for the quota window) is close to the
 * opposite of the correct response to a storm of connection resets (retry on a
 * fresh connection). A tool that reports "many failures" without distinguishing
 * them leaves the most consequential decision to the reader.
 */
export type FailureClass = 'rate_limit' | 'transient_transport' | 'auth' | 'not_found' | 'unknown';

interface Matcher {
  readonly failureClass: FailureClass;
  readonly pattern: RegExp;
}

// Order matters: the first match wins, so the most specific patterns lead.
const MATCHERS: readonly Matcher[] = [
  { failureClass: 'rate_limit', pattern: /\b429\b|rate[\s_-]?limit|too many requests|quota|throttl/i },
  { failureClass: 'auth', pattern: /\b40[13]\b|unauthor|forbidden|invalid[\s_-]?(token|credential|key|secret)|authentication failed/i },
  { failureClass: 'not_found', pattern: /\b404\b|not[\s_-]?found|no such/i },
  {
    failureClass: 'transient_transport',
    pattern:
      /timed?[\s_-]?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket hang ?up|fetch failed|UND_ERR|network|EAI_AGAIN|503|502|504/i,
  },
];

export function classifyError(message: string | null | undefined): FailureClass {
  if (message === null || message === undefined || message.trim() === '') return 'unknown';
  for (const matcher of MATCHERS) {
    if (matcher.pattern.test(message)) return matcher.failureClass;
  }
  return 'unknown';
}

export function describeFailureClass(failureClass: FailureClass): string {
  switch (failureClass) {
    case 'rate_limit':
      return 'an upstream rate limit or exhausted quota';
    case 'transient_transport':
      return 'transient network or transport failures';
    case 'auth':
      return 'rejected credentials or authorisation';
    case 'not_found':
      return 'missing upstream resources';
    case 'unknown':
      return 'an unclassified error';
  }
}
