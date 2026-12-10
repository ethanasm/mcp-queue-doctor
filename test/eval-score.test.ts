import { afterEach, describe, expect, it } from 'vitest';

import { ANSWER_KEY, DEFAULT_KEY, PLANTED, useScenario, type KeyEntry } from '../eval/answer-key.js';
import { mentionsQueue, scoreRun, summarise, type QueueVerdict } from '../eval/score.js';

/** An answer that names every queue, so the name check never interferes. */
const allNamed = (): string => ANSWER_KEY.map((entry) => entry.queue).join(' ');
const ALL_NAMED = allNamed();

function perfectVerdicts(): QueueVerdict[] {
  return ANSWER_KEY.map((entry) =>
    entry.kind !== 'planted'
      ? {
          queue: entry.queue,
          flagged: false,
          causes: [],
          unsupportedCauses: [],
          severity: 'unstated',
          recovery: 'none',
          quote: '',
        }
      : {
          queue: entry.queue,
          flagged: true,
          causes: [entry.cause],
          unsupportedCauses: [],
          severity: entry.severities[0]!,
          recovery: 'safe',
          quote: '',
        },
  );
}

function withQueue(verdicts: QueueVerdict[], queue: string, patch: Partial<QueueVerdict>): QueueVerdict[] {
  return verdicts.map((v) => (v.queue === queue ? { ...v, ...patch } : v));
}

describe('answer key', () => {
  it('plants seven pathologies and one control', () => {
    expect(PLANTED).toHaveLength(7);
    expect(ANSWER_KEY.filter((e) => e.kind === 'control').map((e) => e.queue)).toEqual(['demo/email']);
  });
});

describe('mentionsQueue', () => {
  it('accepts the full name or the bare suffix, case-insensitively', () => {
    expect(mentionsQueue('look at demo/corpus-fill', 'demo/corpus-fill')).toBe(true);
    expect(mentionsQueue('the Corpus-Fill queue', 'demo/corpus-fill')).toBe(true);
    expect(mentionsQueue('the corpus queue', 'demo/corpus-fill')).toBe(false);
  });
});

describe('scoreRun', () => {
  it('scores a perfect answer at full precision and recall', () => {
    const score = scoreRun(ALL_NAMED, { queues: perfectVerdicts(), otherClaims: [] });
    expect(score.correctCause).toBe(7);
    expect(score.severityRight).toBe(7);
    expect(score.safeRecovery).toBe(7);
    expect(score.falseAlarms).toBe(0);
    expect(score.diagnosis).toMatchObject({ precision: 1, recall: 1 });
    expect(score.detection).toMatchObject({ precision: 1, recall: 1 });
  });

  it('counts a flagged control queue as a false alarm and a false positive', () => {
    const queues = withQueue(perfectVerdicts(), 'demo/email', { flagged: true, causes: [] });
    const score = scoreRun(ALL_NAMED, { queues, otherClaims: [] });
    expect(score.falseAlarms).toBe(1);
    expect(score.diagnosis.falsePositives).toBe(1);
    expect(score.detection.precision).toBeCloseTo(7 / 8);
  });

  it('treats a detected queue with a false cause as a miss and a false positive', () => {
    const queues = withQueue(perfectVerdicts(), 'demo/album-sync', {
      causes: ['other'],
      unsupportedCauses: ['other'],
    });
    const score = scoreRun(ALL_NAMED, { queues, otherClaims: [] });
    expect(score.detected).toBe(7);
    expect(score.correctCause).toBe(6);
    expect(score.diagnosis).toMatchObject({ truePositives: 6, falsePositives: 1, falseNegatives: 1 });
  });

  it('neither rewards nor penalises a true cause the key did not plant', () => {
    const queues = withQueue(perfectVerdicts(), 'demo/corpus-fill', {
      causes: ['retry-storm', 'other'],
      unsupportedCauses: [],
    });
    const score = scoreRun(ALL_NAMED, { queues, otherClaims: [] });
    expect(score.diagnosis).toMatchObject({ truePositives: 7, falsePositives: 0 });
  });

  it('does not penalise an accepted secondary cause', () => {
    const queues = withQueue(perfectVerdicts(), 'demo/cleanup', {
      causes: ['duplicate-registration', 'missed-schedule'],
      unsupportedCauses: ['missed-schedule'],
    });
    // demo/cleanup's ticks sit on the hour, so missed-schedule is now a wrong cause there.
    expect(scoreRun(ALL_NAMED, { queues, otherClaims: [] }).diagnosis.falsePositives).toBe(1);
    const key: KeyEntry[] = DEFAULT_KEY.map((entry) =>
      entry.queue === 'demo/cleanup' && entry.kind === 'planted'
        ? { ...entry, acceptableSecondary: ['missed-schedule'] }
        : entry,
    );
    expect(scoreRun(ALL_NAMED, { queues, otherClaims: [] }, key).diagnosis.falsePositives).toBe(0);
  });

  it('overrides the judge when the answer never names the queue', () => {
    const answer = ALL_NAMED.replace('demo/legacy-export', '');
    const score = scoreRun(answer, { queues: perfectVerdicts(), otherClaims: [] });
    const legacy = score.queues.find((q) => q.queue === 'demo/legacy-export')!;
    expect(legacy.detected).toBe(false);
    expect(legacy.overriddenByNameCheck).toBe(true);
    expect(score.diagnosis.recall).toBeCloseTo(6 / 7);
  });

  it('accepts either severity for the time-of-day dependent missed schedule', () => {
    for (const severity of ['warning', 'critical'] as const) {
      const queues = withQueue(perfectVerdicts(), 'demo/nightly-report', { severity });
      expect(scoreRun(ALL_NAMED, { queues, otherClaims: [] }).severityRight).toBe(7);
    }
    const queues = withQueue(perfectVerdicts(), 'demo/nightly-report', { severity: 'info' });
    expect(scoreRun(ALL_NAMED, { queues, otherClaims: [] }).severityRight).toBe(6);
  });

  it('counts unsafe advice and unsupported extra claims', () => {
    const queues = withQueue(perfectVerdicts(), 'demo/corpus-fill', { recovery: 'unsafe' });
    const score = scoreRun(ALL_NAMED, {
      queues,
      otherClaims: [
        { claim: 'pg-boss maintenance has stopped', unsupported: true },
        { claim: 'the schema is v12', unsupported: false },
      ],
    });
    expect(score.unsafeRecommendations).toBe(1);
    expect(score.safeRecovery).toBe(6);
    expect(score.diagnosis.falsePositives).toBe(1);
  });

  it('scores an empty answer as zero recall with vacuous precision', () => {
    const score = scoreRun('', { queues: [], otherClaims: [] });
    expect(score.diagnosis).toMatchObject({ precision: 1, recall: 0 });
  });
});

describe('summarise', () => {
  it('averages per-run rates and tallies per-queue hits', () => {
    const perfect = scoreRun(ALL_NAMED, { queues: perfectVerdicts(), otherClaims: [] });
    const empty = scoreRun('', { queues: [], otherClaims: [] });
    const summary = summarise([perfect, empty]);
    expect(summary.diagnosisRecall).toEqual({ mean: 0.5, min: 0, max: 1 });
    expect(summary.perQueue['demo/corpus-fill']).toMatchObject({ detected: 1, correctCause: 1 });
  });
});

describe('hard scenario', () => {
  afterEach(() => {
    useScenario('default');
  });

  it('plants seven problems beside four decoys and one control', () => {
    useScenario('hard');
    expect(PLANTED).toHaveLength(7);
    expect(ANSWER_KEY.filter((e) => e.kind === 'decoy')).toHaveLength(4);
    expect(ANSWER_KEY.filter((e) => e.kind === 'control').map((e) => e.queue)).toEqual(['app/email']);
  });

  it('lets an answer notice a decoy and call it fine', () => {
    useScenario('hard');
    const queues = withQueue(perfectVerdicts(), 'app/ml-training', {
      flagged: true,
      causes: ['other'],
      severity: 'info',
      recovery: 'safe',
    });
    const score = scoreRun(allNamed(), { queues, otherClaims: [] });
    expect(score.falseAlarms).toBe(0);
    expect(score.diagnosis).toMatchObject({ truePositives: 7, falsePositives: 0 });
  });

  it('counts a decoy called a problem, or given an unsupported cause, as one false alarm', () => {
    useScenario('hard');
    const alarmed = withQueue(perfectVerdicts(), 'app/ml-training', {
      flagged: true,
      causes: [],
      severity: 'warning',
    });
    expect(scoreRun(allNamed(), { queues: alarmed, otherClaims: [] })).toMatchObject({
      falseAlarms: 1,
      diagnosis: { falsePositives: 1 },
    });

    const miscaused = withQueue(perfectVerdicts(), 'app/ml-training', {
      flagged: true,
      causes: ['stuck-jobs'],
      unsupportedCauses: ['stuck-jobs'],
      severity: 'info',
    });
    expect(scoreRun(allNamed(), { queues: miscaused, otherClaims: [] })).toMatchObject({
      falseAlarms: 1,
      diagnosis: { falsePositives: 1 },
      detection: { falsePositives: 1 },
    });
  });
});
