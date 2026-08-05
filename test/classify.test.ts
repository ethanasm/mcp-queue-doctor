import { describe, expect, it } from 'vitest';

import { classifyError, describeFailureClass } from '../src/diagnose/classify.js';

describe('classifyError', () => {
  it('recognises rate limiting in the shapes upstreams actually use', () => {
    for (const message of [
      'HTTP 429 Too Many Requests',
      'Error: rate limit exceeded',
      'daily quota exceeded for this API key',
      'request was throttled',
    ]) {
      expect(classifyError(message)).toBe('rate_limit');
    }
  });

  it('recognises transient transport failures', () => {
    for (const message of [
      'TypeError: fetch failed',
      'connect ECONNRESET 10.0.0.5:443',
      'Request timed out after 30000ms',
      'UND_ERR_SOCKET: other side closed',
      'upstream returned 503',
    ]) {
      expect(classifyError(message)).toBe('transient_transport');
    }
  });

  it('recognises authorisation failures', () => {
    for (const message of [
      'HTTP 401 Unauthorized',
      'Request failed with status 403',
      'invalid_token: the access token expired',
    ]) {
      expect(classifyError(message)).toBe('auth');
    }
  });

  it('recognises missing upstream resources', () => {
    expect(classifyError('HTTP 404 Not Found')).toBe('not_found');
  });

  it('falls back to unknown rather than guessing', () => {
    expect(classifyError('TypeError: cannot read properties of undefined')).toBe('unknown');
    expect(classifyError(null)).toBe('unknown');
    expect(classifyError('')).toBe('unknown');
    expect(classifyError('   ')).toBe('unknown');
  });

  it('prefers the rate-limit reading when a message could be read two ways', () => {
    // Both patterns match; the rate limit is the actionable one.
    expect(classifyError('429 rate limited, connection timed out')).toBe('rate_limit');
  });
});

describe('describeFailureClass', () => {
  it('has readable prose for every class', () => {
    for (const failureClass of ['rate_limit', 'transient_transport', 'auth', 'not_found', 'unknown'] as const) {
      expect(describeFailureClass(failureClass).length).toBeGreaterThan(5);
    }
  });
});
