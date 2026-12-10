I found six problems in your pg-boss queue (schema version 37), plus two minor notes. They're ranked by urgency below. Everything here comes from read-only queries against the `pgboss` tables. The database time was 2026-12-10 17:39 UTC.

## 🔴 Urgent

**1. Three `demo/image-resize` jobs have been stuck in `active` for about 4 hours, and housekeeping looks stopped.**
- They started at 13:19, 13:29 and 13:39 UTC and haven't completed. The queue's `expire_seconds` is 900, so pg-boss should have expired them and retried them about 4 hours ago.
- Every row in `pgboss.queue` shows `monitor_on` and `maintain_on` as null, and all the cached counts (`active_count`, `queued_count` and so on) are 0, even though real jobs exist. My guess is that no pg-boss instance is running maintenance: either `supervise` is turned off or the process doing it has died.
- **What to do:** check that at least one pg-boss instance is running with supervise/maintenance on, and look at its logs. Once maintenance runs, these 3 jobs should expire and retry. If they don't, fail or retry them by hand. Also find out whether the image-resize worker is hung or dead.

**2. `demo/nightly-report` hasn't run in 3 days.**
- It's scheduled for `0 3 * * *` America/New_York, which is 08:00 UTC. The only run on record is from 2026-12-07, so the runs for Dec 8, 9 and 10 are missing. Job retention is 14 days, so these runs were never created, not cleaned up.
- `version.cron_on` is null, and the only cron runs in the table start at 13:00 UTC today (see #5). That suggests nothing was evaluating schedules at 08:00. That's likely, but I haven't confirmed it.
- **What to do:** make sure an instance with scheduling enabled stays up. Then trigger the report by hand (`boss.send('demo/nightly-report')`) for the missed days, if they matter.

**3. `demo/album-sync` fails every time. Its timeout is too short.**
- All 9 jobs, created every 20 minutes from 11:39 to 14:19, ended with `"job expired"` about 60 seconds after starting, each after 2 retries. None have succeeded.
- This queue alone has `expire_seconds = 60`. All the other queues use 900. The handler takes more than a minute.
- No new album-sync jobs have appeared since 14:19, so whatever creates them may also have stopped.
- **What to do:** raise `expireInSeconds` on the queue with `updateQueue`, or speed up or split the handler. Then find out why job creation stopped.

## 🟠 High

**4. `demo/corpus-fill` used up all its retries in about 2.5 minutes against a quota error.**
- 140 jobs failed between 15:39 and 15:42 with `HTTP 429 Too Many Requests ... (daily quota exceeded)`.
- The queue has `retry_delay = 0` and `retry_backoff = false`, so each retry fired about 1 second after the last one. Retrying couldn't help against a daily quota, and the rapid retries added more calls against the exhausted quota.
- **What to do:** re-queue these 140 jobs after the quota resets. Set `retryDelay` and `retryBackoff: true` on the queue. Also add rate limiting on the sending side, for example by throttling or using `singletonSeconds`, so one batch can't use up the whole daily quota.

## 🟡 Medium

**5. `demo/cleanup` runs twice every hour.**
- Each hourly slot from 13:00 to 17:00 has 2 identical completed jobs (10 jobs for 5 slots). That usually means two processes are both calling `schedule()` or running cron for the same queue, or the cron dedupe isn't working.
- It's harmless as long as cleanup is idempotent, but it points to the same deployment problem as #1 and #2: which instances run cron, and when did they start?

**6. 40 `demo/webhooks` jobs were permanently lost on Dec 5.**
- They all failed with `ECONNREFUSED 10.0.0.5:443` between 17:39 and 18:18 on Dec 5, after 2 retries each.
- That outage is over: the 3 most recent webhook jobs completed fine.
- No queue has a dead-letter queue configured, so those 40 deliveries were simply dropped.
- **What to do:** decide whether to replay them (their payloads are still in `pgboss.job`). Consider adding a `deadLetter` queue and retry backoff for webhooks.

## ⚪ Minor
- **`demo/legacy-export`:** this queue was created Oct 26 and has no jobs. It's probably dead config you can delete.
- **`demo/email` is healthy:** about 3 jobs per hour, all completed, each starting about 1 second after it was queued.

**Suggested order:** first get maintenance and scheduling running reliably on a known set of instances. That covers #1 and #2 and probably #5. Then fix album-sync's timeout (#3), add retry delays to corpus-fill (#4), and decide whether to replay the lost corpus-fill and webhook jobs.
