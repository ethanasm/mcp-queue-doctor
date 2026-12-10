import { describe, expect, it } from 'vitest';

import { evaluateSchedules, queuesWithMultipleSchedules } from '../src/pgboss/schedule.js';
import type { ScheduleRow } from '../src/queue/types.js';

const NOW = new Date('2026-08-05T12:00:00.000Z');

function schedule(overrides: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    queue: 'app/cron',
    key: '',
    cron: '0 3 * * *',
    timezone: 'UTC',
    updatedAt: '2026-07-01T00:00:00.000Z',
    createdAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

function evaluate(
  rows: ScheduleRow[],
  lastFired: Record<string, string>,
  graceSeconds = 900,
  now: Date = NOW,
) {
  return evaluateSchedules({
    schedules: rows,
    lastFired: new Map(Object.entries(lastFired)),
    now,
    graceSeconds,
  });
}

describe('evaluateSchedules', () => {
  it('derives the surrounding firings from the cron expression', () => {
    const [status] = evaluate([schedule()], { 'app/cron': '2026-08-05T03:00:05.000Z' });

    expect(status?.expectedPreviousAt).toBe('2026-08-05T03:00:00.000Z');
    expect(status?.nextExpectedAt).toBe('2026-08-06T03:00:00.000Z');
    expect(status?.missed).toBe(false);
  });

  it('respects the schedule timezone rather than assuming UTC', () => {
    // 07:00 America/New_York is 11:00 UTC while daylight saving is in effect.
    const [status] = evaluate(
      [schedule({ cron: '0 7 * * *', timezone: 'America/New_York' })],
      { 'app/cron': '2026-08-05T11:00:10.000Z' },
    );

    expect(status?.expectedPreviousAt).toBe('2026-08-05T11:00:00.000Z');
    expect(status?.missed).toBe(false);
  });

  it('flags a firing that predates the last expected tick', () => {
    const [status] = evaluate([schedule()], { 'app/cron': '2026-08-02T03:00:05.000Z' });

    expect(status?.missed).toBe(true);
    expect(status?.latenessSeconds).toBe(9 * 3600);
  });

  it('flags a schedule that has never fired', () => {
    const [status] = evaluate([schedule()], {});

    expect(status?.missed).toBe(true);
    expect(status?.lastFiredAt).toBeNull();
  });

  it('withholds judgement on a tick still inside the grace window', () => {
    // Five minutes past an hourly tick: pg-boss polls rather than firing on
    // the instant, so the 12:00 tick cannot be judged yet. The 11:00 one can,
    // and it fired.
    const [status] = evaluate(
      [schedule({ cron: '0 * * * *' })],
      { 'app/cron': '2026-08-05T11:00:05.000Z' },
      900,
      new Date('2026-08-05T12:05:00.000Z'),
    );

    expect(status?.expectedPreviousAt).toBe('2026-08-05T11:00:00.000Z');
    expect(status?.missed).toBe(false);
    expect(status?.latenessSeconds).toBeNull();
  });

  it('can miss a cron that fires as often as the grace window', () => {
    // Every 15 minutes, last fired two hours ago. The latest tick is always
    // inside the 15-minute grace window, so judging only it never fired.
    const [status] = evaluate(
      [schedule({ cron: '*/15 * * * *' })],
      { 'app/cron': '2026-08-05T10:00:02.000Z' },
      900,
      new Date('2026-08-05T12:07:00.000Z'),
    );

    expect(status?.expectedPreviousAt).toBe('2026-08-05T11:45:00.000Z');
    expect(status?.missed).toBe(true);
  });

  it('does not miss a frequent cron that is firing', () => {
    const [status] = evaluate(
      [schedule({ cron: '*/5 * * * *' })],
      { 'app/cron': '2026-08-05T12:05:01.000Z' },
      900,
      new Date('2026-08-05T12:07:00.000Z'),
    );

    expect(status?.missed).toBe(false);
  });

  it('judges once the grace window has passed', () => {
    const [status] = evaluate(
      [schedule({ cron: '0 * * * *' })],
      {},
      900,
      new Date('2026-08-05T12:20:00.000Z'),
    );

    expect(status?.missed).toBe(true);
    expect(status?.latenessSeconds).toBe(20 * 60);
  });

  it('does not blame a schedule registered after its last expected tick', () => {
    const [status] = evaluate(
      [schedule({ createdAt: '2026-08-05T09:00:00.000Z' })],
      {},
    );

    expect(status?.missed).toBe(false);
    expect(status?.tooNewToJudge).toBe(true);
  });

  it('still judges a schedule registered before its last tick', () => {
    const [status] = evaluate(
      [schedule({ createdAt: '2026-08-01T00:00:00.000Z' })],
      {},
    );

    expect(status?.missed).toBe(true);
    expect(status?.tooNewToJudge).toBe(false);
  });

  it('reports an unparseable cron instead of guessing', () => {
    const [status] = evaluate([schedule({ cron: 'every other tuesday' })], {});

    expect(status?.cronError).not.toBeNull();
    expect(status?.missed).toBe(false);
    expect(status?.expectedPreviousAt).toBeNull();
  });

  it('survives a missing creation timestamp', () => {
    const [status] = evaluate([schedule({ createdAt: null })], {});

    expect(status?.missed).toBe(true);
  });
});

describe('queuesWithMultipleSchedules', () => {
  it('finds queues whose last-fired signal cannot be attributed', () => {
    const rows = [
      schedule({ queue: 'a', key: 'morning' }),
      schedule({ queue: 'a', key: 'evening' }),
      schedule({ queue: 'b' }),
    ];

    expect(queuesWithMultipleSchedules(rows)).toEqual(['a']);
  });

  it('returns nothing when every queue has one schedule', () => {
    expect(queuesWithMultipleSchedules([schedule({ queue: 'a' })])).toEqual([]);
  });
});
