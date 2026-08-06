import { describe, expect, it } from 'vitest';

import { parseThresholds, THRESHOLD_KEYS } from '../src/diagnose/thresholds.js';
import { DEFAULT_THRESHOLDS } from '../src/diagnose/types.js';

function parse(raw: string | undefined) {
  const problems: string[] = [];
  const result = parseThresholds(raw, problems);
  return { ...result, problems };
}

describe('parseThresholds', () => {
  it('returns the defaults when nothing is set', () => {
    for (const raw of [undefined, '', '   ']) {
      const { thresholds, overridden, problems } = parse(raw);
      expect(thresholds).toEqual(DEFAULT_THRESHOLDS);
      expect(overridden).toEqual([]);
      expect(problems).toEqual([]);
    }
  });

  it('merges a partial override over the defaults', () => {
    const { thresholds, overridden, problems } = parse('{"stormMinFailures":50}');

    expect(problems).toEqual([]);
    expect(thresholds.stormMinFailures).toBe(50);
    // Everything else is untouched.
    expect(thresholds.stormPeakPerMinute).toBe(DEFAULT_THRESHOLDS.stormPeakPerMinute);
    expect(overridden).toEqual(['stormMinFailures']);
  });

  it('accepts every documented key, so the bounds table cannot drift from the type', () => {
    const all = Object.fromEntries(
      THRESHOLD_KEYS.map((key) => [key, DEFAULT_THRESHOLDS[key]]),
    );
    const { overridden, problems } = parse(JSON.stringify(all));

    expect(problems).toEqual([]);
    expect([...overridden].sort()).toEqual([...THRESHOLD_KEYS].sort());
  });

  it('rejects an unknown key rather than ignoring it', () => {
    // The failure this prevents: someone "tunes" a rule via a typo, the rule
    // keeps firing on the default, and nothing ever said so.
    const { thresholds, problems } = parse('{"stormMinFailure":50}');

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/unknown key "stormMinFailure"/);
    // and it lists what would have worked
    expect(problems[0]).toMatch(/stormMinFailures/);
    expect(thresholds.stormMinFailures).toBe(DEFAULT_THRESHOLDS.stormMinFailures);
  });

  it('rejects a value outside its range', () => {
    const { problems } = parse('{"stormDominantShare":50}');
    expect(problems[0]).toMatch(/between 0 and 1/);
  });

  it('rejects a non-integer where a count is expected', () => {
    const { problems } = parse('{"stormMinFailures":1.5}');
    expect(problems[0]).toMatch(/must be an integer/);
  });

  it('allows a fractional value where a share is expected', () => {
    const { thresholds, problems } = parse('{"stormDominantShare":0.75}');
    expect(problems).toEqual([]);
    expect(thresholds.stormDominantShare).toBe(0.75);
  });

  it.each(['{"stormMinFailures":"50"}', '{"stormMinFailures":null}', '{"stormMinFailures":true}'])(
    'rejects a non-numeric value: %s',
    (raw) => {
      expect(parse(raw).problems[0]).toMatch(/must be a finite number/);
    },
  );

  it('reports every problem at once rather than the first', () => {
    const { problems } = parse('{"nope":1,"stormMinFailures":-5,"expiryProximity":9}');
    expect(problems).toHaveLength(3);
  });

  it.each(['not json', '[1,2]', '"a string"', '42'])('rejects %s as the whole value', (raw) => {
    const { thresholds, problems } = parse(raw);
    expect(problems).toHaveLength(1);
    expect(thresholds).toEqual(DEFAULT_THRESHOLDS);
  });

  it('does not let a prototype key smuggle itself in', () => {
    const { thresholds, problems } = parse('{"constructor":1,"__proto__":2}');
    expect(problems.length).toBeGreaterThan(0);
    expect(thresholds).toEqual(DEFAULT_THRESHOLDS);
  });
});
