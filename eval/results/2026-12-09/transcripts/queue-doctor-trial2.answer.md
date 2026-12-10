I found 2 critical problems and 4 warnings. Two more things look alarming but probably aren't broken. Several of the problems may share one cause: **pg-boss's background processes (maintenance and cron) may have stopped running.** I couldn't confirm that from here. The checks below will tell you.

## Critical: fix now

**1. Burst of 429 errors in `demo/corpus-fill`**
- 140 jobs failed in under 3 minutes (03:47–03:50 UTC), peaking at 50 a minute.
- 128 of them (91%) failed with the same error: `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`.
- This is one problem showing up 140 times: the job keeps hitting the API after its daily quota ran out.
- **What to do:** stop adding jobs to this queue until the quota resets. Find out when it resets and resume then. Add a pause in the client so that after a few 429s in a row it stops calling the API for a while, instead of every job retrying on its own.
- **Don't bulk-retry these jobs yet.** The quota is still used up, so a retry sweep will just cause a second burst of failures.
- The other 12 failures are a separate bug: `TypeError: Cannot read properties of undefined (reading "tracks")`. The code is probably reading a response that didn't contain the data it expected, maybe an error response. Look at this separately.

**2. Three stuck jobs in `demo/image-resize`**
- The jobs have been "active" for 4.0–4.3 hours. Their workers stopped checking in about 3–3.3 hours ago, so whatever was running them is almost certainly gone (crashed, killed by running out of memory, or a replaced container).
- I looked at job `55e4d6e5…` in detail. It started at 01:27 UTC with a **15-minute timeout (expire = 900s)**, so pg-boss should have reclaimed it around 01:42. It has been past its timeout for about 4 hours and is still marked active.
- That points to pg-boss maintenance not running, because maintenance is what reclaims expired jobs. If it has stopped, stuck jobs will pile up in every queue.
- **What to do:** first confirm no worker is still running these jobs. Then check that the process that starts pg-boss is up and maintenance is enabled. If maintenance is running, it will clear these jobs by itself. Only fail the rows by hand if you're certain no worker holds them; otherwise the same job will run twice.

## Warnings

**3. `demo/nightly-report` didn't run yesterday.** It's scheduled for 03:00 New York time daily. The last run was 2026-12-07, and the 2026-12-09 run never happened. The next one is due at 08:00 UTC today (03:00 in New York), so check this before then.

**4. `demo/cleanup` missed its 05:00 UTC run, and was running twice per run before that.**
- The schedule is every hour on the hour (`0 * * * *`). But its last 5 runs were all enqueued at **:47:30 past the hour, two jobs each time**.
- A pg-boss schedule would enqueue at :00, so these jobs are probably being added by something else, most likely your own code adding jobs directly, or registration code running twice (hot reload and instrumentation hooks are the usual causes).
- That suggests the pg-boss schedule itself hasn't fired recently, which fits with #3.
- **What to do:** find what is enqueuing cleanup at :47 and make your registration code safe to run twice. Also make sure the cleanup handler is safe to run twice, because some runs already have.

**Checks for #2–#4.** Run `SELECT version, cron_on FROM pgboss.version;`. If `cron_on` is old, pg-boss's scheduler has stopped, which would explain both missed schedules. Then check that the process that calls `boss.start()` is running and has maintenance and scheduling turned on. The jobs in #2 being 4 hours past their timeout point the same way.

**5. `demo/album-sync` jobs are hitting their 60-second timeout.** All 9 recent failures ran for 58–60 seconds, so pg-boss is cutting them off rather than the code failing. Retrying won't help. Either give the handler its own time limit under 60s so it stops cleanly and saves its progress, or raise the queue's timeout if the work really takes longer than 60s.

## Probably fine (just so these don't mislead you)
- **`demo/webhooks` has 40 failed jobs, but none from the last 24 hours.** They're old records pg-boss keeps for 14 days, not something breaking now.
- **`demo/legacy-export` has had no jobs for at least 14 days.** That's fine if it only runs when asked. If work should be arriving, check whatever is supposed to be adding the jobs.

## Order to work through
1. Pause `corpus-fill` (and don't retry).
2. Check `cron_on` and whether pg-boss maintenance is running; that could explain #2, #3 and #4.
3. Handle the stuck `image-resize` jobs.
4. Find what's enqueuing `cleanup` twice.
5. Tune `album-sync`.

All of this comes from the job and schedule tables. No app logs were available, so I couldn't see why the image-resize workers died. Also, every queue is named `demo/…`; if this is a test database rather than production, adjust the urgency accordingly.
