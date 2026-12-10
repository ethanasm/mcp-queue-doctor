import { CronExpressionParser } from 'cron-parser';

import type { ScheduleRow, ScheduleStatus } from '../queue/types.js';

/**
 * Grace period before a cron queue counts as having missed its slot.
 *
 * pg-boss polls rather than firing on the instant, and a deploy that restarts
 * the process across the scheduled minute delays a firing without anything
 * being wrong. Flagging at the exact tick would produce a warning most
 * mornings, which is the fastest way to teach an operator to ignore the tool.
 */
export const DEFAULT_GRACE_SECONDS = 15 * 60;

/** Bounds the walk back past the grace window; a once-a-minute cron needs 16. */
const MAX_TICKS_BACK = 1_000;

export interface EvaluateSchedulesOptions {
  readonly schedules: readonly ScheduleRow[];
  /** Latest observed enqueue per queue name. */
  readonly lastFired: ReadonlyMap<string, string>;
  readonly now: Date;
  readonly graceSeconds?: number;
}

/**
 * Compare each registered schedule against what actually fired.
 *
 * The expectation comes from pg-boss's own `schedule` table — cron expression
 * and timezone — so the common case needs no configuration at all. This is a
 * step past the health check this server is extracted from, which carried a
 * hand-maintained list of expected jobs that had to be edited every time a
 * cron was added, and silently stopped covering anything nobody remembered to
 * add.
 */
export function evaluateSchedules(options: EvaluateSchedulesOptions): ScheduleStatus[] {
  const graceSeconds = options.graceSeconds ?? DEFAULT_GRACE_SECONDS;
  const now = options.now;

  return options.schedules.map((schedule): ScheduleStatus => {
    const lastFiredAt = options.lastFired.get(schedule.queue) ?? null;

    let expectedPreviousAt: string | null = null;
    let nextExpectedAt: string | null = null;
    let cronError: string | null = null;

    try {
      const previous = CronExpressionParser.parse(schedule.cron, {
        currentDate: now,
        tz: schedule.timezone,
      });
      // Judge the latest tick that is past the grace window, not the latest
      // tick. For a cron that fires at least as often as the grace window
      // (every 15 minutes, every 5), the latest tick is always inside it, so
      // judging only that tick meant such a schedule could never be missed.
      let tick = previous.prev().toDate();
      for (let step = 0; step < MAX_TICKS_BACK && now.getTime() - tick.getTime() < graceSeconds * 1000; step++) {
        tick = previous.prev().toDate();
      }
      expectedPreviousAt = tick.toISOString();

      const upcoming = CronExpressionParser.parse(schedule.cron, {
        currentDate: now,
        tz: schedule.timezone,
      });
      nextExpectedAt = upcoming.next().toDate().toISOString();
    } catch (err) {
      cronError = err instanceof Error ? err.message : String(err);
    }

    if (cronError !== null || expectedPreviousAt === null) {
      return {
        ...schedule,
        lastFiredAt,
        expectedPreviousAt,
        nextExpectedAt,
        latenessSeconds: null,
        missed: false,
        tooNewToJudge: false,
        cronError,
      };
    }

    const expectedMs = Date.parse(expectedPreviousAt);
    const sinceExpectedSeconds = Math.round((now.getTime() - expectedMs) / 1000);

    // Inside the grace window there is nothing to conclude yet: the tick may
    // simply not have been picked up.
    if (sinceExpectedSeconds < graceSeconds) {
      return {
        ...schedule,
        lastFiredAt,
        expectedPreviousAt,
        nextExpectedAt,
        latenessSeconds: null,
        missed: false,
        tooNewToJudge: false,
        cronError: null,
      };
    }

    // A schedule registered after its last expected tick cannot have missed
    // it. Without this every newly added cron reports as missing on its first
    // day — the kind of false positive that trains people to ignore alerts.
    const registeredAt = schedule.createdAt === null ? null : Date.parse(schedule.createdAt);
    if (registeredAt !== null && Number.isFinite(registeredAt) && registeredAt > expectedMs) {
      return {
        ...schedule,
        lastFiredAt,
        expectedPreviousAt,
        nextExpectedAt,
        latenessSeconds: null,
        missed: false,
        tooNewToJudge: true,
        cronError: null,
      };
    }

    const firedForThisTick =
      lastFiredAt !== null && Date.parse(lastFiredAt) >= expectedMs;

    return {
      ...schedule,
      lastFiredAt,
      expectedPreviousAt,
      nextExpectedAt,
      latenessSeconds: firedForThisTick ? null : sinceExpectedSeconds,
      missed: !firedForThisTick,
      tooNewToJudge: false,
      cronError: null,
    };
  });
}

/**
 * Queues carrying more than one schedule. Worth surfacing because the
 * last-fired signal is per queue, so for these the missed-schedule verdict
 * cannot distinguish which schedule fired.
 */
export function queuesWithMultipleSchedules(schedules: readonly ScheduleRow[]): string[] {
  const counts = new Map<string, number>();
  for (const schedule of schedules) {
    counts.set(schedule.queue, (counts.get(schedule.queue) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, count]) => count > 1).map(([queue]) => queue);
}
