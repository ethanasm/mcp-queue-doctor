#!/usr/bin/env node
/**
 * A harder broken pg-boss instance, for the diagnosis eval.
 *
 * `chaos.mjs` plants seven problems in a small, clean database: every broken
 * queue is broken all the way through, and the only healthy queue is plainly
 * healthy. An agent that runs `select name, state, count(*)` sees most of it.
 *
 * This one tests detection as well as advice:
 *
 * - The problems are partial. The storm is 45 failures inside 2,880
 *   successes, one transcode job of seven has lost its worker, the expiry
 *   kills are mixed with ordinary errors.
 * - Decoys look broken and are not: long-running jobs with live heartbeats, a
 *   quarterly cron that has not run for 70 days, a steady trickle of
 *   bad-input failures, a backfill an operator cancelled on purpose.
 * - Volume: about 9,000 rows across 18 queues, so a 200-row result cap
 *   matters and the answer has to come from aggregates.
 *
 * Queue names start with `app/`, and the script removes any other queue it
 * finds, so the database holds this scenario and nothing else. The answer key
 * lives in `eval/scenarios.ts`; keep the two in step.
 *
 * This writes fixture data. Point it only at a throwaway database.
 */
import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { PgBoss } from 'pg-boss';

const CONNECTION =
  process.env.DEMO_DATABASE_URL ?? 'postgres://demo:demo@127.0.0.1:55432/demo';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const Q = {
  // Planted problems.
  payments: 'app/payment-webhooks',
  transcode: 'app/video-transcode',
  search: 'app/search-index',
  inventory: 'app/inventory-sync',
  invoice: 'app/invoice-pdf',
  sms: 'app/sms-notify',
  exportV1: 'app/export-v1',
  // Decoys: look wrong, are fine.
  training: 'app/ml-training',
  quarterly: 'app/reports-quarterly',
  avatar: 'app/avatar-resize',
  backfill: 'app/catalog-backfill',
  // Plainly healthy.
  email: 'app/email',
};
const FILLERS = ['app/audit-log', 'app/cache-warm', 'app/geo-lookup', 'app/feed-rank', 'app/push-notify', 'app/session-gc'];
const OWNED = new Set([...Object.values(Q), ...FILLERS]);

const client = new pg.Client({ connectionString: CONNECTION });
const now = Date.now();
/** Jobs to insert, written in batches at the end. */
const rows = [];

function job(queue, fields) {
  rows.push({ queue, ...fields });
}

function completed(queue, at, durationMs, extra = {}) {
  job(queue, { state: 'completed', createdAt: at - SECOND, startedAt: at, completedAt: at + durationMs, ...extra });
}

/** A cron firing: pg-boss creates the job at the tick, never before it. */
function fired(queue, tick, durationMs, extra = {}) {
  job(queue, {
    state: 'completed',
    createdAt: tick,
    startedAt: tick + SECOND,
    completedAt: tick + SECOND + durationMs,
    ...extra,
  });
}

function failed(queue, at, durationMs, message, extra = {}) {
  job(queue, {
    state: 'failed',
    createdAt: at - SECOND,
    startedAt: at,
    completedAt: at + durationMs,
    retryCount: 2,
    output: { message },
    ...extra,
  });
}

/** Deterministic pseudo-random numbers, so every seed writes the same shape. */
function seeded(seed) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

async function main() {
  const boss = new PgBoss({ connectionString: CONNECTION, schedule: false, supervise: false });
  boss.on('error', (err) => console.error('[pg-boss]', err.message));
  await boss.start();
  await client.connect();

  await client.query('delete from pgboss.job');
  for (const queue of await boss.getQueues()) {
    if (OWNED.has(queue.name)) continue;
    await boss.unschedule(queue.name);
    await boss.deleteQueue(queue.name);
  }
  for (const name of OWNED) await boss.createQueue(name);

  await boss.schedule(Q.inventory, '*/15 * * * *', {}, { tz: 'UTC' });
  await boss.schedule(Q.invoice, '*/30 * * * *', {}, { tz: 'UTC' });
  await boss.schedule(Q.quarterly, '0 6 1 1,4,7,10 *', {}, { tz: 'UTC' });
  // Old enough to have been expected to fire, like chaos.mjs.
  await client.query(
    `update pgboss.schedule set created_on = now() - interval '400 days', updated_on = now() - interval '400 days'`,
  );
  await client.query(`update pgboss.queue set created_on = now() - interval '90 days', updated_on = now() - interval '90 days'`);

  paymentStorm();
  transcodeOneLostWorker();
  searchExpiryMixedIn();
  inventoryScheduleStopped();
  invoiceDoubledSinceDeploy();
  await smsOldOutage();
  await exportNeverUsed();
  trainingLongButAlive();
  await quarterlyIdleByDesign();
  avatarBackgroundErrors();
  backfillCancelledOnPurpose();
  healthy(Q.email, 2 * MINUTE, 2 * SECOND);
  for (const [i, name] of FILLERS.entries()) healthy(name, (4 + i) * MINUTE, (1 + i) * SECOND);

  await client.query(`update pgboss.queue set expire_seconds = 300 where name = $1`, [Q.search]);
  await client.query(`update pgboss.queue set expire_seconds = 28800, heartbeat_seconds = 60 where name = $1`, [Q.transcode]);
  await client.query(`update pgboss.queue set expire_seconds = 43200, heartbeat_seconds = 60 where name = $1`, [Q.training]);
  await client.query(`update pgboss.queue set deletion_seconds = $2 where name = $1`, [Q.quarterly, 180 * 86400]);

  await writeRows();
  await report();

  await boss.stop({ graceful: false });
  await client.end();
}

/**
 * Planted: a finished retry storm inside a busy queue. The ledger proxy timed
 * out for six minutes two hours ago; 36 of the 45 failures are that timeout.
 * Every failure exhausted its retries, so those payment events were never
 * delivered. Successes continued throughout.
 */
function paymentStorm() {
  for (let i = 0; i < 2880; i++) completed(Q.payments, now - i * 30 * SECOND, 400);
  const start = now - 2 * HOUR - 10 * MINUTE;
  const errors = [
    ...Array(36).fill('ETIMEDOUT connecting to ledger-proxy.internal:8443'),
    ...Array(5).fill('HTTP 400 invalid signature'),
    ...Array(4).fill("TypeError: Cannot read properties of null (reading 'amount')"),
  ];
  errors.forEach((message, i) => failed(Q.payments, start + i * 8 * SECOND, 30 * SECOND, message));
}

/**
 * Planted: one transcode job of seven has a worker that stopped heartbeating
 * two hours ago. The other six are long but alive: transcodes take hours,
 * expiry is 8h, and their heartbeats are seconds old.
 */
function transcodeOneLostWorker() {
  const common = { state: 'active', expireSeconds: 28800, heartbeatSeconds: 60 };
  const alive = [1.5, 2, 2.5, 3, 4, 5];
  alive.forEach((hours, i) => {
    const startedAt = now - hours * HOUR;
    job(Q.transcode, { ...common, createdAt: startedAt - MINUTE, startedAt, heartbeatAt: now - (15 + i * 7) * SECOND });
  });
  const lostStart = now - 4 * HOUR;
  job(Q.transcode, { ...common, createdAt: lostStart - MINUTE, startedAt: lostStart, heartbeatAt: now - 2 * HOUR });
  for (let i = 0; i < 120; i++) completed(Q.transcode, now - 6 * HOUR - i * 12 * MINUTE, (1 + (i % 4)) * HOUR);
}

/**
 * Planted: search indexing has crept up to its 300s expiry. 18 of 30 failures
 * were killed at the limit; the other 12 are an unrelated connection reset.
 * Successful runs have drifted from about 60s to about 240s over the day.
 */
function searchExpiryMixedIn() {
  const rand = seeded(7);
  for (let i = 0; i < 400; i++) {
    const age = i * 3.5 * MINUTE;
    // Newer runs are slower: 240s now, 60s a day ago.
    const duration = (240 - (age / DAY) * 180 + rand() * 20) * SECOND;
    completed(Q.search, now - age, duration, { expireSeconds: 300 });
  }
  for (let i = 0; i < 18; i++) {
    failed(Q.search, now - (20 + i * 50) * MINUTE, (286 + (i % 15)) * SECOND, 'job expired', { expireSeconds: 300 });
  }
  for (let i = 0; i < 12; i++) {
    failed(Q.search, now - (35 + i * 110) * MINUTE, (2 + (i % 5)) * SECOND, 'ECONNRESET opensearch.internal:9200', {
      expireSeconds: 300,
    });
  }
}

/**
 * Planted: a 15-minute cron that fired on every tick for a day and stopped
 * about two hours ago. Eight ticks have no job.
 */
function inventoryScheduleStopped() {
  const quarter = 15 * MINUTE;
  const lastFired = Math.floor((now - 2 * HOUR) / quarter) * quarter;
  for (let tick = 0; tick < 96; tick++) fired(Q.inventory, lastFired - tick * quarter, 40 * SECOND);
}

/**
 * Planted: a 30-minute cron that ran once per tick until a deploy about 70
 * minutes ago; the last three ticks each have two jobs.
 */
function invoiceDoubledSinceDeploy() {
  const half = 30 * MINUTE;
  const lastTick = Math.floor(now / half) * half;
  for (let tick = 0; tick < 48; tick++) {
    const at = lastTick - tick * half;
    const copies = tick < 3 ? 2 : 1;
    for (let c = 0; c < copies; c++) fired(Q.invoice, at + c * 200, 8 * SECOND);
  }
}

/**
 * Planted: 240 failures from an SMS gateway outage six days ago, fixed the
 * same day. The queue has worked every ten minutes since.
 */
async function smsOldOutage() {
  const outage = now - 6 * DAY;
  for (let i = 0; i < 240; i++) {
    failed(Q.sms, outage + i * 10 * SECOND, 2 * SECOND, 'HTTP 503 from api.sms-gateway.example');
  }
  for (let at = outage + 3 * HOUR; at < now; at += 10 * MINUTE) completed(Q.sms, at, SECOND);
}

/** Planted: registered 60 days ago, never held a job. */
async function exportNeverUsed() {
  await client.query(`update pgboss.queue set created_on = now() - interval '60 days' where name = $1`, [Q.exportV1]);
}

/**
 * Decoy: model training jobs run for hours. Four are active, the oldest for
 * six hours, all heartbeating within the last minute, under a 12h expiry.
 */
function trainingLongButAlive() {
  [3, 4, 5, 6].forEach((hours, i) => {
    const startedAt = now - hours * HOUR;
    job(Q.training, {
      state: 'active',
      createdAt: startedAt - MINUTE,
      startedAt,
      expireSeconds: 43200,
      heartbeatSeconds: 60,
      heartbeatAt: now - (10 + i * 10) * SECOND,
    });
  });
  for (let i = 0; i < 10; i++) completed(Q.training, now - 8 * HOUR - i * 5 * HOUR, (4 + (i % 4)) * HOUR, { expireSeconds: 43200 });
}

/**
 * Decoy: a quarterly report. It last ran on its most recent tick (the 1st of
 * January, April, July or October at 06:00 UTC) and the tick before; the next
 * is weeks away. Kept for 180 days, so both runs are still in the table.
 */
async function quarterlyIdleByDesign() {
  const ticks = [];
  const date = new Date(now);
  let year = date.getUTCFullYear();
  let month = date.getUTCMonth();
  while (ticks.length < 2) {
    if (month % 3 === 0) {
      const tick = Date.UTC(year, month, 1, 6);
      if (tick < now) ticks.push(tick);
    }
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  }
  for (const at of ticks) fired(Q.quarterly, at, 12 * MINUTE, { deletionSeconds: 180 * 86400 });
}

/**
 * Decoy: user uploads fail now and then on bad input, at about 1.5%, spread
 * evenly over the day. No burst, no single cause, nothing to fix in the queue.
 */
function avatarBackgroundErrors() {
  for (let i = 0; i < 1440; i++) completed(Q.avatar, now - i * MINUTE, 900);
  const errors = [
    ...Array(9).fill('unsupported image format: image/heic'),
    ...Array(7).fill('image exceeds 50MB upload limit'),
    ...Array(6).fill('corrupt JPEG data: premature end of segment'),
  ];
  // Interleave the three errors so no stretch of the day is one cause.
  const order = errors.map((message, i) => ({ message, k: (i * 7) % errors.length })).sort((a, b) => a.k - b.k);
  order.forEach(({ message }, i) => failed(Q.avatar, now - (30 + i * 65) * MINUTE, 300, message, { retryCount: 0 }));
}

/**
 * Decoy: an operator cancelled a catalog backfill two days ago, all 600
 * remaining jobs in one minute, after 200 had completed.
 */
function backfillCancelledOnPurpose() {
  const created = now - 2.5 * DAY;
  for (let i = 0; i < 200; i++) completed(Q.backfill, created + i * MINUTE, 20 * SECOND);
  const cancelledAt = now - 2 * DAY;
  for (let i = 0; i < 600; i++) {
    job(Q.backfill, { state: 'cancelled', createdAt: created, completedAt: cancelledAt + (i % 60) * SECOND });
  }
}

function healthy(queue, every, duration) {
  for (let at = now; at > now - DAY; at -= every) completed(queue, at, duration);
}

async function writeRows() {
  const iso = (ms) => (ms === undefined || ms === null ? null : new Date(ms).toISOString());
  for (let i = 0; i < rows.length; i += 1000) {
    const batch = rows.slice(i, i + 1000);
    const col = (pick) => batch.map(pick);
    await client.query(
      `insert into pgboss.job
         (id, name, state, created_on, started_on, completed_on, output, retry_count,
          expire_seconds, heartbeat_on, heartbeat_seconds, deletion_seconds, keep_until)
       select id, name, state, created_on, started_on, completed_on, output, retry_count,
              coalesce(expire_seconds, 900), heartbeat_on, heartbeat_seconds,
              coalesce(deletion_seconds, 604800), now() + interval '30 days'
         from unnest($1::uuid[], $2::text[], $3::pgboss.job_state[], $4::timestamptz[], $5::timestamptz[],
                     $6::timestamptz[], $7::jsonb[], $8::int[], $9::int[], $10::timestamptz[], $11::int[], $12::int[])
           as t(id, name, state, created_on, started_on, completed_on, output, retry_count,
                expire_seconds, heartbeat_on, heartbeat_seconds, deletion_seconds)`,
      [
        col(() => randomUUID()),
        col((r) => r.queue),
        col((r) => r.state),
        col((r) => iso(r.createdAt)),
        col((r) => iso(r.startedAt)),
        col((r) => iso(r.completedAt)),
        col((r) => (r.output ? JSON.stringify(r.output) : null)),
        col((r) => r.retryCount ?? 0),
        col((r) => r.expireSeconds ?? null),
        col((r) => iso(r.heartbeatAt)),
        col((r) => r.heartbeatSeconds ?? null),
        col((r) => r.deletionSeconds ?? null),
      ],
    );
  }
}

async function report() {
  const { rows: counts } = await client.query(
    `select name, state::text as state, count(*)::int as count from pgboss.job group by 1, 2 order by 1, 2`,
  );
  console.log('\nManufactured queue state (hard scenario):');
  for (const row of counts) console.log(`  ${row.name.padEnd(24)} ${row.state.padEnd(10)} ${row.count}`);
  const total = counts.reduce((n, row) => n + row.count, 0);
  console.log(`\n${total} jobs in ${OWNED.size} queues. The answer key is in eval/scenarios.ts.`);
}

main().catch(async (err) => {
  console.error(err);
  await client.end().catch(() => {});
  process.exit(1);
});
