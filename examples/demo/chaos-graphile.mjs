#!/usr/bin/env node
/**
 * Manufacture a broken graphile-worker instance, in the same throwaway
 * database the pg-boss demo uses.
 *
 * The point of this one is not "more failures" — it is the contrast. Run it
 * next to chaos.mjs and ask the same question of both, and the difference in
 * the answers is the whole capability design:
 *
 *   graphile-worker deletes a job when it succeeds, has no per-job expiry, no
 *   worker heartbeats, and keeps its cron expressions in a config file rather
 *   than the database. So four of the seven rules have no data to work with.
 *
 * They stay SILENT rather than reporting zero. A zero reads like a
 * measurement — "0 missed schedules" sounds like an all-clear when the truth
 * is "this backend cannot tell you". `server_info` lists the reduced
 * capabilities and `diagnose` explains each omission.
 *
 * This writes fixture data. Point it only at a throwaway database.
 */
import pg from 'pg';
import { makeWorkerUtils } from 'graphile-worker';

const CONNECTION =
  process.env.DEMO_DATABASE_URL ?? 'postgres://demo:demo@127.0.0.1:55432/demo';

const SCHEMA = 'graphile_worker';

const TASKS = {
  corpusFill: 'demo/corpus-fill',
  imageResize: 'demo/image-resize',
  email: 'demo/email',
};

const reset = process.argv.includes('--reset');

async function main() {
  const pool = new pg.Pool({ connectionString: CONNECTION });

  if (reset) {
    // Everything graphile owns lives in its schema, so dropping it is a
    // complete reset — and leaves the pg-boss demo in the same database alone.
    await pool.query(`drop schema if exists ${SCHEMA} cascade`);
    await pool.end();
    console.log(`Dropped the ${SCHEMA} schema. The pg-boss demo is untouched.`);
    return;
  }

  // Start clean so re-running does not stack fixtures on the last run's.
  await pool.query(`drop schema if exists ${SCHEMA} cascade`);

  const utils = await makeWorkerUtils({ connectionString: CONNECTION });
  await utils.migrate();

  // 1. Retry storm — one upstream fault reproduced many times, not many faults.
  for (let i = 0; i < 60; i++) {
    await utils.addJob(TASKS.corpusFill, { artist: `artist-${i}` });
  }
  // graphile has no API for "pretend this already failed", so the rows are
  // shaped directly. They are otherwise ordinary rows, read through exactly
  // the same queries the tool would run against a real installation.
  await pool.query(
    `update ${SCHEMA}._private_jobs j
        set attempts = j.max_attempts,
            last_error = 'HTTP 429 Too Many Requests (daily quota exceeded)',
            updated_at = now() - (random() * interval '3 minutes')
      where j.task_id = (select id from ${SCHEMA}._private_tasks
                          where identifier = $1)`,
    [TASKS.corpusFill],
  );

  // 2. Stuck jobs — locked hours ago by a worker that never came back. Note
  //    what is missing versus the pg-boss demo: there is no heartbeat here, so
  //    the finding can say "held for 5h" but not "the worker stopped checking
  //    in 3h ago". The tool reports the age and leaves heartbeat null.
  for (let i = 0; i < 3; i++) {
    await utils.addJob(TASKS.imageResize, { asset: `asset-${i}` });
  }
  await pool.query(
    `update ${SCHEMA}._private_jobs j
        set locked_at = now() - interval '5 hours',
            locked_by = 'worker-1'
      where j.task_id = (select id from ${SCHEMA}._private_tasks
                          where identifier = $1)`,
    [TASKS.imageResize],
  );

  // 3. The control. A diagnostic that flags everything is as useless as one
  //    that flags nothing.
  for (let i = 0; i < 5; i++) {
    await utils.addJob(TASKS.email, { to: `user-${i}@example.test` });
  }

  await utils.release();
  await pool.end();

  console.log(`
Planted into the ${SCHEMA} schema:

  ${TASKS.corpusFill.padEnd(20)} 60 failures, all HTTP 429      -> retry-storm
  ${TASKS.imageResize.padEnd(20)} 3 jobs locked 5h ago           -> stuck-jobs
  ${TASKS.email.padEnd(20)} ordinary queued work           -> nothing (control)

Point an MCP client at this schema with QUEUE_DOCTOR_BACKEND=graphile and ask
what is wrong. Then compare with the pg-boss demo: four rules that fire there
stay silent here, because graphile-worker has no expiry, no heartbeats, no
in-database schedules, and deletes finished jobs. That silence is deliberate —
run server_info to see the capabilities it declared.
`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
