The queue has two urgent problems and four that need attention. Two other findings look like failures but aren't. I ran the full diagnosis and then checked the queue counts, the schedules and the recent failures. The tools only read the database and didn't change anything. They can't see your app logs, so the evidence comes from database rows only.

## 🔴 Critical

**1. Retry storm in `demo/corpus-fill`: all 140 jobs in this queue have failed**
- **Evidence:** 140 jobs failed and none completed. All the failures came in under 3 minutes (03:48–03:50 UTC), with up to 50 per minute. 128 of them (91%) are `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`.
- **The other 12 failures** are `TypeError: Cannot read properties of undefined (reading "tracks")`. They are the most recent ones, each failing within a second. My guess is the handler reads a rate-limited or empty response as if it were a good one. That's a second bug to fix even after the quota resets.
- **What to do:** Stop sending jobs to this queue until the daily quota resets. Then add a cooldown: after several 429s in a row, pause calls to the API instead of letting every job retry. **Don't retry all the failed jobs at once yet.** The API is still over quota, so you'd just get a second storm.

**2. Three jobs stuck in `demo/image-resize` with no worker**
- **Evidence:** The jobs have been active for 4.0h, 4.2h and 4.3h, but this queue's expiry limit is 15 minutes (900s). Their last heartbeat was about 3 hours ago, so the worker holding them almost certainly died (crash, out of memory, or the container was replaced).
- **Why it matters beyond this queue:** These jobs are hours past expiry and pg-boss still hasn't reclaimed them. That suggests **pg-boss's background maintenance isn't running**, and that would affect every queue.
- **What to do:** First check whether a worker is actually running for this queue. Then confirm pg-boss is being started with maintenance and cron enabled. If it is, maintenance will reclaim these jobs by itself. Only fail the rows by hand if you're sure no live worker holds them. Otherwise the same job could run twice.

## 🟠 Warnings

**3. `demo/album-sync` jobs are cut off at the 60s expiry.** All 9 recent failures ran 58–60 seconds, right up to the limit. The handler isn't crashing; pg-boss is cutting it off, so the error it reports isn't the real cause. Either raise the expiry above the real runtime, or give the handler its own time limit under 60s and process the oldest work first, so each run still makes progress.

**4. `demo/nightly-report` didn't run last night.** Its last run was Dec 7. It was due at 03:00 New York time on Dec 9 and is about 22h overdue. Together with #2, this points to pg-boss cron not running. Check `SELECT version, cron_on FROM pgboss.version;`. If `cron_on` is old, cron and maintenance have both stopped.

**5 & 6. `demo/cleanup` runs twice per run, and at the wrong time.** The diagnosis reports these as two separate findings, but one cause probably explains both:
- Each of the last 5 runs created **2 jobs**, which means the cleanup work has been running twice.
- The schedule is `0 * * * *` (on the hour, UTC), but every run happened at **:48:11**, never at :00. It is labelled "missed by 48m", but it runs every hour, just at the wrong minute.
- Runs at the same odd minute every hour, two at a time, suggest pg-boss cron isn't creating these jobs. More likely something else in your code is: for example a timer started when the app boots, which ran twice (hot reload or a doubled startup hook). Find where `demo/cleanup` jobs get created, make sure that setup can only run once, and check that running cleanup twice did no harm.

## ℹ️ These look broken but aren't
- **`demo/webhooks` shows 40 failed jobs:** None of them failed in the last 24h, and 3 jobs completed. pg-boss keeps finished jobs for 14 days, so these are old failures. Count failures by when they happened, not by what's still stored.
- **`demo/legacy-export` is empty:** It was created 45 days ago, has no schedule, and has had no jobs for at least 14 days. That's fine if it's only used on demand. If it should be getting work, check the code that sends it jobs, not the worker.

## Suggested order
1. Stop sending jobs to `corpus-fill` and wait for the API quota to reset.
2. Check `cron_on` and whether pg-boss maintenance is running. That one check likely explains #2 and #4.
3. Find what's creating `cleanup` jobs twice.
4. Fix the `album-sync` time limit and the `tracks` TypeError.
