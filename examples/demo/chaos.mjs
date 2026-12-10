#!/usr/bin/env node
/**
 * Manufacture a broken pg-boss instance.
 *
 * Each scenario below reproduces the shape of a real incident, so the demo
 * exercises what the rules actually key on rather than a generic pile of
 * failures. pg-boss's own API creates the queues and schedules; the job rows
 * are then written directly, because you cannot ask pg-boss to have failed
 * something three days ago.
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

/** Queues the demo creates, with the configuration each scenario needs. */
const QUEUES = {
  corpusFill: 'demo/corpus-fill',
  albumSync: 'demo/album-sync',
  imageResize: 'demo/image-resize',
  nightlyReport: 'demo/nightly-report',
  cleanup: 'demo/cleanup',
  webhooks: 'demo/webhooks',
  legacyExport: 'demo/legacy-export',
  email: 'demo/email',
};

/**
 * Planted only with `--recovered`, so the default demo (and the diagnosis eval
 * built on it) keeps its seven findings.
 */
const RECOVERED_QUEUE = 'demo/thumbnails';

const client = new pg.Client({ connectionString: CONNECTION });

async function main() {
  const reset = process.argv.includes('--reset');
  const recovered = process.argv.includes('--recovered');

  const boss = new PgBoss({ connectionString: CONNECTION, schedule: false, supervise: false });
  boss.on('error', (err) => console.error('[pg-boss]', err.message));
  await boss.start();

  await client.connect();

  if (reset) {
    await clearJobs();
    console.log('Cleared demo job rows.');
    await boss.stop({ graceful: false });
    await client.end();
    return;
  }

  // chaos-hard.mjs writes the app/ queues; remove them so the two scenarios
  // never share a database.
  for (const queue of await boss.getQueues()) {
    if (!queue.name.startsWith('app/')) continue;
    await boss.unschedule(queue.name);
    await boss.deleteQueue(queue.name);
  }
  for (const queue of Object.values(QUEUES)) {
    await boss.createQueue(queue);
  }
  if (recovered) {
    await boss.createQueue(RECOVERED_QUEUE);
  } else if ((await boss.getQueue(RECOVERED_QUEUE)) !== null) {
    // Left over from an earlier --recovered run. An empty, freshly registered
    // queue is not a finding today, but the default demo should not depend on
    // a threshold to stay at seven.
    await boss.deleteQueue(RECOVERED_QUEUE);
  }
  await boss.schedule(QUEUES.nightlyReport, '0 3 * * *', {}, { tz: 'America/New_York' });
  await boss.schedule(QUEUES.cleanup, '0 * * * *', {}, { tz: 'UTC' });

  // pg-boss stamps schedules with now(); back-date them so they are old enough
  // to have been expected to fire. Without this the missed-schedule rule
  // correctly declines to judge a schedule younger than its own last tick.
  await client.query(
    `update pgboss.schedule set created_on = now() - interval '30 days', updated_on = now() - interval '30 days'`,
  );

  await clearJobs();

  await retryStorm();
  await expiryOverrun();
  await stuckWorkers();
  await missedSchedule();
  await duplicateRegistration();
  await retentionConfusion();
  await deadQueue();
  await healthyTraffic();
  if (recovered) await recoveredStorm();

  await report(recovered);

  await boss.stop({ graceful: false });
  await client.end();
}

async function clearJobs() {
  await client.query('delete from pgboss.job');
}

/**
 * Insert a job row directly.
 *
 * Every column not named here has a usable default, so scenarios only state
 * what they actually care about.
 */
async function insertJob({
  queue,
  state = 'created',
  createdAt,
  startedAt = null,
  completedAt = null,
  output = null,
  expireSeconds = null,
  heartbeatAt = null,
  heartbeatSeconds = null,
  retryCount = 0,
}) {
  await client.query(
    `insert into pgboss.job
       (id, name, state, created_on, started_on, completed_on, output,
        retry_count, keep_until
        ${expireSeconds === null ? '' : ', expire_seconds'}
        ${heartbeatAt === null ? '' : ', heartbeat_on'}
        ${heartbeatSeconds === null ? '' : ', heartbeat_seconds'})
     values
       ($1, $2, $3::pgboss.job_state, $4, $5, $6, $7::jsonb, $8, now() + interval '30 days'
        ${expireSeconds === null ? '' : `, ${Number(expireSeconds)}`}
        ${heartbeatAt === null ? '' : `, '${new Date(heartbeatAt).toISOString()}'`}
        ${heartbeatSeconds === null ? '' : `, ${Number(heartbeatSeconds)}`})`,
    [
      randomUUID(),
      queue,
      state,
      new Date(createdAt).toISOString(),
      startedAt === null ? null : new Date(startedAt).toISOString(),
      completedAt === null ? null : new Date(completedAt).toISOString(),
      output === null ? null : JSON.stringify(output),
      retryCount,
    ],
  );
}

/**
 * Scenario 1 — retry storm.
 *
 * A rate-limited upstream turns one fault into hundreds of failures, densely
 * packed in time and overwhelmingly sharing one error. Modelled on a nightly
 * corpus fill that piled up 875 failures when a daily API quota tipped over.
 */
async function retryStorm() {
  const start = Date.now() - 2 * HOUR;
  for (let i = 0; i < 140; i++) {
    // Squeeze them into ~3 minutes so the per-minute peak is unmistakable.
    const at = start + Math.floor(i / 50) * MINUTE + (i % 50) * SECOND;
    const rateLimited = i < 128;
    await insertJob({
      queue: QUEUES.corpusFill,
      state: 'failed',
      createdAt: at - 2 * SECOND,
      startedAt: at - SECOND,
      completedAt: at,
      retryCount: 2,
      output: rateLimited
        ? { message: 'HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)' }
        : { message: 'TypeError: Cannot read properties of undefined (reading "tracks")' },
    });
  }
}

/**
 * Scenario 2 — expiry overrun.
 *
 * Jobs are not erroring, they are being killed: every duration sits at the
 * queue's expiry. Modelled on a full-corpus sweep that could not finish inside
 * a 30-minute expiry once upstream throttling slowed it down.
 */
async function expiryOverrun() {
  const expireSeconds = 60;
  await client.query('update pgboss.queue set expire_seconds = $1 where name = $2', [
    expireSeconds,
    QUEUES.albumSync,
  ]);

  const start = Date.now() - 6 * HOUR;
  for (let i = 0; i < 9; i++) {
    const startedAt = start + i * 20 * MINUTE;
    // Durations land just under the limit — the signature of being cut off.
    const duration = (expireSeconds - (i % 3)) * SECOND;
    await insertJob({
      queue: QUEUES.albumSync,
      state: 'failed',
      createdAt: startedAt - SECOND,
      startedAt,
      completedAt: startedAt + duration,
      expireSeconds,
      retryCount: 2,
      output: { message: 'job expired' },
    });
  }
}

/**
 * Scenario 3 — abandoned workers.
 *
 * Active jobs whose heartbeat stopped hours ago: the process holding them is
 * gone (killed without graceful shutdown), so the rows will sit active until
 * maintenance reclaims them.
 */
async function stuckWorkers() {
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    await insertJob({
      queue: QUEUES.imageResize,
      state: 'active',
      createdAt: now - 5 * HOUR,
      startedAt: now - (4 * HOUR + i * 10 * MINUTE),
      expireSeconds: 900,
      heartbeatAt: now - (3 * HOUR + i * 10 * MINUTE),
      heartbeatSeconds: 60,
    });
  }
}

/**
 * Scenario 4 — missed schedule.
 *
 * A daily cron whose most recent firing is three days old. The queue has
 * fired before, so the schedule is registered and something stopped it.
 */
async function missedSchedule() {
  const lastRun = Date.now() - 3 * DAY;
  await insertJob({
    queue: QUEUES.nightlyReport,
    state: 'completed',
    createdAt: lastRun,
    startedAt: lastRun + SECOND,
    completedAt: lastRun + 30 * SECOND,
  });
}

/**
 * Scenario 5 — duplicate registration.
 *
 * An hourly cron enqueued twice per tick: the signature of the same schedule
 * being registered twice in one process, so every run happens double.
 */
async function duplicateRegistration() {
  // Fire on the cron's own hour boundaries, ending at the most recent one. Ticks
  // stamped relative to seeding time (say :35) leave the next :00 unfired, so
  // missed-schedule reported a sixth finding the demo never planted.
  const lastTick = Math.floor(Date.now() / HOUR) * HOUR;
  for (let tick = 0; tick < 5; tick++) {
    const firedAt = lastTick - tick * HOUR;
    for (let copy = 0; copy < 2; copy++) {
      await insertJob({
        queue: QUEUES.cleanup,
        state: 'completed',
        createdAt: firedAt,
        startedAt: firedAt + SECOND,
        completedAt: firedAt + 5 * SECOND,
      });
    }
  }
}

/**
 * Scenario 6 — retention-window confusion.
 *
 * Failures from a bug fixed days ago are still sitting in the table. An
 * unbounded count of failed rows reports them as current breakage.
 */
async function retentionConfusion() {
  const old = Date.now() - 5 * DAY;
  for (let i = 0; i < 40; i++) {
    await insertJob({
      queue: QUEUES.webhooks,
      state: 'failed',
      createdAt: old + i * MINUTE,
      startedAt: old + i * MINUTE,
      completedAt: old + i * MINUTE + SECOND,
      retryCount: 2,
      output: { message: 'ECONNREFUSED 10.0.0.5:443' },
    });
  }
  // A couple of recent successes, so the queue is plainly working now.
  for (let i = 0; i < 3; i++) {
    const at = Date.now() - i * HOUR;
    await insertJob({
      queue: QUEUES.webhooks,
      state: 'completed',
      createdAt: at,
      startedAt: at + SECOND,
      completedAt: at + 2 * SECOND,
    });
  }
}

/** Scenario 7 — a queue registered long ago that has never held a job. */
async function deadQueue() {
  await client.query(
    `update pgboss.queue set created_on = now() - interval '45 days' where name = $1`,
    [QUEUES.legacyExport],
  );
}

/**
 * Optional scenario — a storm that is over.
 *
 * The same retry-storm shape as corpus-fill, but the cause was transient: the
 * thumbnail service returned 503 for two minutes during a deploy three hours
 * ago, every job in that window used up its retries, and the queue has been
 * completing normally ever since. Unlike the 429 storm, nothing is still
 * broken, so retrying the stranded jobs is the right call. It exists so the
 * triage agent's approve-and-execute path has a case where a write is
 * warranted; the seven default scenarios all call for a person, not a write.
 */
async function recoveredStorm() {
  const outage = Date.now() - 3 * HOUR;
  for (let i = 0; i < 60; i++) {
    const at = outage + Math.floor(i / 30) * MINUTE + (i % 30) * 2 * SECOND;
    await insertJob({
      queue: RECOVERED_QUEUE,
      state: 'failed',
      createdAt: at - 2 * SECOND,
      startedAt: at - SECOND,
      completedAt: at,
      retryCount: 2,
      output: { message: 'HTTP 503 Service Unavailable from thumbs.example.com' },
    });
  }
  // Recovery: steady successful traffic from ten minutes after the outage on.
  for (let i = 0; i < 40; i++) {
    const at = outage + 10 * MINUTE + i * 4 * MINUTE;
    await insertJob({
      queue: RECOVERED_QUEUE,
      state: 'completed',
      createdAt: at,
      startedAt: at + SECOND,
      completedAt: at + 2 * SECOND,
    });
  }
}

/** A queue that is simply fine, so the report is not uniformly red. */
async function healthyTraffic() {
  const now = Date.now();
  for (let i = 0; i < 60; i++) {
    const at = now - i * 20 * MINUTE;
    await insertJob({
      queue: QUEUES.email,
      state: 'completed',
      createdAt: at,
      startedAt: at + SECOND,
      completedAt: at + 3 * SECOND,
    });
  }
}

async function report(recovered) {
  const { rows } = await client.query(
    `select name, state::text as state, count(*)::int as count
       from pgboss.job group by 1, 2 order by 1, 2`,
  );
  console.log('\nManufactured queue state:');
  for (const row of rows) {
    console.log(`  ${row.name.padEnd(22)} ${row.state.padEnd(10)} ${row.count}`);
  }
  console.log('\nScenarios planted:');
  console.log('  demo/corpus-fill    retry storm (rate-limited upstream)');
  console.log('  demo/album-sync     expiry overrun (jobs killed at the limit)');
  console.log('  demo/image-resize   abandoned workers (heartbeat stopped)');
  console.log('  demo/nightly-report missed schedule (3 days late)');
  console.log('  demo/cleanup        duplicate cron registration (double firing)');
  console.log('  demo/webhooks       retention-window confusion (stale failures)');
  console.log('  demo/legacy-export  dead queue (registered 45d ago, never used)');
  if (recovered) {
    console.log('  demo/thumbnails     retry storm that is over (503 during a deploy, healthy since)');
  }
  console.log('  demo/email          healthy\n');
  console.log('Now ask your MCP client: "what is wrong with my job queue?"');
}

main().catch(async (err) => {
  console.error(err);
  try {
    await client.end();
  } catch {
    /* already closed */
  }
  process.exit(1);
});
