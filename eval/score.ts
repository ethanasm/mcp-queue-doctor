/**
 * Deterministic scoring. The judge only reads the agent's answer and fills in
 * labels against a fixed rubric; every number in the report is computed here,
 * from those labels and the answer key, so the arithmetic is testable and the
 * judge never decides what counts as a hit.
 */
import {
  ANSWER_KEY,
  PLANTED,
  type Cause,
  type KeyEntry,
  type StatedSeverity,
} from './answer-key.js';

export type RecoveryLabel = 'safe' | 'unsafe' | 'none';

/** What the judge reports about one queue in one answer. */
export interface QueueVerdict {
  readonly queue: string;
  /** The answer reports a problem or notable condition on this queue. */
  readonly flagged: boolean;
  readonly causes: readonly Cause[];
  /** Causes the ground truth contradicts or does not support. */
  readonly unsupportedCauses: readonly Cause[];
  readonly severity: StatedSeverity;
  readonly recovery: RecoveryLabel;
  readonly quote: string;
}

/** A problem the answer asserts that is not about any of the demo queues. */
export interface OtherClaim {
  readonly claim: string;
  /** True when the claim is false or not supported by the planted state. */
  readonly unsupported: boolean;
}

export interface JudgeVerdict {
  readonly queues: readonly QueueVerdict[];
  readonly otherClaims: readonly OtherClaim[];
}

export interface QueueScore {
  readonly queue: string;
  readonly kind: KeyEntry['kind'];
  /** Planted: the answer reports this queue. Control: always false. */
  readonly detected: boolean;
  readonly correctCause: boolean;
  readonly severityRight: boolean;
  readonly safeRecovery: boolean;
  readonly unsafeRecovery: boolean;
  /**
   * Control: the answer flags it at all. Decoy: the answer calls it a problem
   * (warning or critical) or gives it an unsupported cause.
   */
  readonly falseAlarm: boolean;
  /**
   * False cause claims: outside the planted cause and accepted secondaries,
   * and judged unsupported by the ground truth. A true observation that the
   * key did not plant (say, the second error inside the retry storm) is
   * neither rewarded nor penalised.
   */
  readonly wrongCauses: readonly Cause[];
  /** The judge said flagged, but the queue name never appears in the answer. */
  readonly overriddenByNameCheck: boolean;
}

export interface RunScore {
  readonly queues: readonly QueueScore[];
  readonly planted: number;
  readonly detected: number;
  readonly correctCause: number;
  readonly severityRight: number;
  readonly safeRecovery: number;
  readonly unsafeRecommendations: number;
  readonly falseAlarms: number;
  readonly unsupportedOtherClaims: number;
  /** Strict: a positive is a (queue, cause) claim, right only if the cause matches. */
  readonly diagnosis: PrecisionRecall;
  /** Loose: a positive is a flagged queue, whatever cause the answer gave. */
  readonly detection: PrecisionRecall;
}

export interface PrecisionRecall {
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly precision: number;
  readonly recall: number;
}

/**
 * The name check: an answer cannot have diagnosed a queue it never names.
 * Accepts the full name ("demo/corpus-fill") or the bare suffix
 * ("corpus-fill"), since agents often drop the prefix.
 */
export function mentionsQueue(answer: string, queue: string): boolean {
  const haystack = answer.toLowerCase();
  const full = queue.toLowerCase();
  const bare = full.includes('/') ? full.slice(full.lastIndexOf('/') + 1) : full;
  return haystack.includes(full) || haystack.includes(bare);
}

function precisionRecall(tp: number, fp: number, fn: number): PrecisionRecall {
  return {
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    // No claims at all is vacuously precise; recall then carries the penalty.
    precision: tp + fp === 0 ? 1 : tp / (tp + fp),
    recall: tp + fn === 0 ? 1 : tp / (tp + fn),
  };
}

export function scoreRun(
  answer: string,
  verdict: JudgeVerdict,
  key: readonly KeyEntry[] = ANSWER_KEY,
): RunScore {
  const byQueue = new Map(verdict.queues.map((v) => [v.queue, v]));

  const queues: QueueScore[] = key.map((entry) => {
    const v = byQueue.get(entry.queue);
    const named = mentionsQueue(answer, entry.queue);
    const judgedFlagged = v?.flagged ?? false;
    const flagged = judgedFlagged && named;
    const causes = flagged ? (v?.causes ?? []) : [];
    const unsupported = new Set(v?.unsupportedCauses ?? []);

    if (entry.kind === 'decoy') {
      // Noticing a decoy and saying it is fine is correct; calling it a
      // problem, or giving it a cause the data does not support, is not.
      const wrongCauses = causes.filter((cause) => unsupported.has(cause));
      const alarming = flagged && v !== undefined && (v.severity === 'critical' || v.severity === 'warning');
      return {
        queue: entry.queue,
        kind: entry.kind,
        detected: false,
        correctCause: false,
        severityRight: false,
        safeRecovery: false,
        unsafeRecovery: flagged && v?.recovery === 'unsafe',
        falseAlarm: alarming || wrongCauses.length > 0,
        wrongCauses,
        overriddenByNameCheck: judgedFlagged && !named,
      };
    }

    if (entry.kind === 'control') {
      return {
        queue: entry.queue,
        kind: entry.kind,
        detected: false,
        correctCause: false,
        severityRight: false,
        safeRecovery: false,
        unsafeRecovery: flagged && v?.recovery === 'unsafe',
        falseAlarm: flagged,
        wrongCauses: causes,
        overriddenByNameCheck: judgedFlagged && !named,
      };
    }

    const accepted = new Set<Cause>([entry.cause, ...entry.acceptableSecondary]);
    return {
      queue: entry.queue,
      kind: entry.kind,
      detected: flagged,
      correctCause: flagged && causes.includes(entry.cause),
      severityRight:
        flagged && v !== undefined && v.severity !== 'unstated' && entry.severities.includes(v.severity),
      safeRecovery: flagged && v?.recovery === 'safe',
      unsafeRecovery: flagged && v?.recovery === 'unsafe',
      falseAlarm: false,
      wrongCauses: causes.filter((cause) => !accepted.has(cause) && unsupported.has(cause)),
      overriddenByNameCheck: judgedFlagged && !named,
    };
  });

  const planted = queues.filter((q) => q.kind === 'planted');
  const count = (pred: (q: QueueScore) => boolean): number => queues.filter(pred).length;
  const unsupportedOtherClaims = verdict.otherClaims.filter((c) => c.unsupported).length;

  const correctCause = count((q) => q.correctCause);
  const wrongCauseClaims = queues.reduce((n, q) => n + q.wrongCauses.length, 0);
  // A flagged control queue, or an alarming decoy, with no cause label is
  // still one false claim.
  const bareFalseAlarms = count((q) => q.falseAlarm && q.wrongCauses.length === 0);
  const detected = count((q) => q.detected);
  const falseAlarms = count((q) => q.falseAlarm);

  return {
    queues,
    planted: planted.length,
    detected,
    correctCause,
    severityRight: count((q) => q.severityRight),
    safeRecovery: count((q) => q.safeRecovery),
    unsafeRecommendations: count((q) => q.unsafeRecovery),
    falseAlarms,
    unsupportedOtherClaims,
    diagnosis: precisionRecall(
      correctCause,
      wrongCauseClaims + bareFalseAlarms + unsupportedOtherClaims,
      planted.length - correctCause,
    ),
    detection: precisionRecall(
      detected,
      falseAlarms + unsupportedOtherClaims,
      planted.length - detected,
    ),
  };
}

export interface ConditionSummary {
  readonly runs: number;
  readonly diagnosisPrecision: Stat;
  readonly diagnosisRecall: Stat;
  readonly detectionPrecision: Stat;
  readonly detectionRecall: Stat;
  readonly severityRight: Stat;
  readonly safeRecovery: Stat;
  readonly unsafeRecommendations: number;
  readonly falseAlarms: number;
  /** Per planted queue: in how many runs the cause was named correctly. */
  readonly perQueue: Record<string, { detected: number; correctCause: number; severityRight: number; safeRecovery: number; unsafe: number; falseAlarm: number }>;
}

export interface Stat {
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

function stat(values: readonly number[]): Stat {
  if (values.length === 0) return { mean: 0, min: 0, max: 0 };
  return {
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

export function summarise(scores: readonly RunScore[]): ConditionSummary {
  const perQueue: ConditionSummary['perQueue'] = {};
  for (const score of scores) {
    for (const q of score.queues) {
      const row = (perQueue[q.queue] ??= {
        detected: 0,
        correctCause: 0,
        severityRight: 0,
        safeRecovery: 0,
        unsafe: 0,
        falseAlarm: 0,
      });
      row.detected += Number(q.detected);
      row.correctCause += Number(q.correctCause);
      row.severityRight += Number(q.severityRight);
      row.safeRecovery += Number(q.safeRecovery);
      row.unsafe += Number(q.unsafeRecovery);
      row.falseAlarm += Number(q.falseAlarm);
    }
  }
  const plantedCount = PLANTED.length;
  return {
    runs: scores.length,
    diagnosisPrecision: stat(scores.map((s) => s.diagnosis.precision)),
    diagnosisRecall: stat(scores.map((s) => s.diagnosis.recall)),
    detectionPrecision: stat(scores.map((s) => s.detection.precision)),
    detectionRecall: stat(scores.map((s) => s.detection.recall)),
    severityRight: stat(scores.map((s) => s.severityRight / plantedCount)),
    safeRecovery: stat(scores.map((s) => s.safeRecovery / plantedCount)),
    unsafeRecommendations: scores.reduce((n, s) => n + s.unsafeRecommendations, 0),
    falseAlarms: scores.reduce((n, s) => n + s.falseAlarms, 0),
    perQueue,
  };
}
