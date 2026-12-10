I found two critical problems, three things that need fixing soon, and two that look broken but aren't. All of this comes from read-only checks against your `pgboss` schema (pg-boss v12, schema version 37, a version the tool supports). I didn't change anything.

## 🔴 Critical

**1. `demo/corpus-fill`: one cause behind 140 failures in under 3 minutes**
- **What happened:** 140 jobs failed between 03:44 and 03:47 UTC, up to 50 a minute. 128 of them failed with the same error: `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`. Each job used all its retries (2 of 2). You've used up the daily quota on api.example.com.
- **A second bug:** the last 12 failures (from 03:46:50 on) are a different error: `TypeError: Cannot read properties of undefined (reading "tracks")`. They come right after the 429s, so the API is probably now sending back a body without `tracks` (likely an error response), and your handler reads it without checking. That's a code bug that will come back the next time the API misbehaves.
- **What to do:**
  - Stop adding jobs to this queue until the quota resets. Find out from the provider when that is.
  - **Don't bulk-retry the failed jobs yet.** The quota is still exhausted, so you'd just cause the same flood of failures again.
  - Add a cooldown to your API client: after N 429s in a row, stop calling for a set time instead of letting every job retry on its own.
  - Check the response before reading `.tracks`, and fail with a clear error if it's missing.

**2. `demo/image-resize`: 3 jobs held by a worker that's gone**
- **What happened:** 3 jobs have been active for 4.0–4.3 hours. The worker last checked in 3.0–3.3 hours ago. The timeout (expiry) is 900s (15 min), so all 3 are about 4 hours past it.
- **Why this matters beyond the 3 jobs:** pg-boss's maintenance is supposed to take back jobs that pass their timeout. It hasn't, so maintenance may not be running at all. That fits with the schedule problems below.
- **What to do:**
  - Check whether any worker is actually running for this queue.
  - Check that the process running pg-boss is up with maintenance turned on.
  - Only if you're sure no worker still holds these jobs, mark them failed by hand. Doing that while a worker is alive means the same job runs twice.

## 🟡 Needs fixing soon

**3. Scheduled jobs aren't firing on time, and the timing looks wrong**
- **What's missed:**
  - `demo/nightly-report` (`0 3 * * *` New York time) last ran on **Dec 7**, so it has missed at least the Dec 9 run.
  - `demo/cleanup` (`0 * * * *`) missed its 05:00 UTC run.
- **What looks off:** every recorded run, for both schedules, is at **:44:24 past the hour**, not on the hour as the schedules say. My guess is that these jobs aren't coming from pg-boss's scheduler at all. Something in your app is probably adding them from its own timer, started at :44 when the process booted. If that's right, pg-boss's scheduler may have stopped.
- **First check:** `SELECT version, cron_on FROM pgboss.version;`. If `cron_on` is old, the scheduler is down, which fits with problem 2.

**4. `demo/cleanup` runs twice each time**
- The last 5 hourly runs each created 2 jobs, not 1.
- This usually means the job or worker is registered twice in the same process. Common causes are hot reload, a framework calling your startup code twice, or monitoring hooks.
- **What to do:** make the registration safe to call more than once, and check that the cleanup handler doesn't break if it runs twice. It already has.

**5. `demo/album-sync` jobs are hitting the timeout**
- All 9 recent failures ran 58–60s against a 60s timeout, so pg-boss is cutting them off mid-run.
- The error message they record is a side effect of being stopped. Retrying won't help.
- **What to do:** give the handler its own time limit under 60s so it stops cleanly, and process the oldest items first. Or, if the work really needs longer, raise the timeout (`expire_seconds`).

## ℹ️ Looks broken but isn't
- **`demo/webhooks`:** its 40 failed jobs are all more than 24h old. pg-boss keeps finished jobs for 14 days, so these are old failures, not anything breaking now.
- **`demo/legacy-export`:** no jobs in at least 14 days, and nothing schedules it. That's fine if it only runs on demand. If work should be arriving, check whatever is supposed to add the jobs, not the worker.

## Order to tackle
1. Stop new corpus-fill jobs and leave the failed ones alone until the quota resets.
2. Check whether the pg-boss process is running with maintenance and the scheduler on. That one cause could explain problems 2 and 3.
3. Fix the double registration on cleanup.
4. Fix the `.tracks` check and the album-sync time limit.

There are no logs connected to this tool (no Axiom set up), so I couldn't see the stack traces behind these errors. If you want, I can pull the full record for any job above.
