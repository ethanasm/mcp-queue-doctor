I've finished checking the queue tables and am writing up what I found. Everything below comes from read-only queries against the `pgboss` schema. The database clock read 2026‑12‑10 17:36 UTC.

## Summary
Email and webhooks are working normally. Four things are broken or wrong, and one more is worth a look.

### 🔴 1. Three `demo/image-resize` jobs have been stuck in `active` for about 4 hours (urgent)
- They started at 13:16, 13:26 and 13:36 UTC. Their last heartbeats were at 14:16, 14:26 and 14:36, and nothing since.
- The queue's timeout (`expire_seconds`) is 900s and each job's `heartbeat_seconds` is 60. pg-boss should have failed and retried these hours ago, but it hasn't.
- In `pgboss.queue`, `monitor_on` and `maintain_on` are null for every queue. Every queue's counters also read 0, even though there are real jobs. Together this suggests pg-boss's maintenance/supervision loop isn't running in any of your processes. That loop is what expires stale jobs.
- **Fix:** Make sure at least one pg-boss instance runs with supervision on (`supervise: true` / not disabled, and maintenance not turned off). Find out why the image-resize worker stopped sending heartbeats around 14:16–14:36; it probably crashed or hung. Once supervision runs, these jobs will expire and retry. You can also fail or retry them by hand with `boss.fail(...)` / `boss.retry(...)`.

### 🔴 2. Every `demo/album-sync` job fails because its timeout is too short (urgent)
- Nine of nine jobs failed with `"job expired"`, each about 59–60s after starting.
- This is the only queue with `expire_seconds = 60`; all the others use 900. The work takes longer than 60 seconds, so every attempt times out, including both retries.
- No new album-sync jobs have arrived since 14:16. It had been running every 20 minutes, so whatever creates these jobs seems to have stopped too. That happened at about the same time the image-resize heartbeats stopped.
- **Fix:** Raise the timeout (`expireInSeconds`) for this queue to match how long the job really takes, or add heartbeats. Then check why new jobs stopped being created.

### 🟠 3. `demo/corpus-fill` burned through its retries against an API's rate limit and then hit a code bug
- All 140 jobs failed between 15:36 and 15:39. 128 of them got `HTTP 429 … (daily quota exceeded)` from api.example.com.
- The queue has `retry_delay = 0` and `retry_backoff = false`, so all three attempts ran right away against a daily quota and couldn't succeed. About one job per second kept hitting the limit.
- The last 12 jobs failed with `TypeError: Cannot read properties of undefined (reading "tracks")`. That's most likely your handler reading a response body that isn't there, perhaps from the rate-limited API. It's a code bug either way.
- `dead_letter` is null, so these jobs are just marked failed and nothing will rerun them.
- **Fix:** Set `retryDelay` and `retryBackoff: true`, or catch the 429 and reschedule the job after the quota resets (`startAfter`). Guard the `.tracks` access. Throttle how fast jobs are created. Once the quota resets, re-queue the 140 failed jobs.

### 🟠 4. The cron schedules look wrong
- **`demo/cleanup` (`0 * * * *`) runs twice every hour.** Every hour from 13:00 to 17:00 has two identical jobs created at the same second. This usually means two instances are creating the scheduled jobs without deduplication, possibly running different versions or pointed at different schemas. It's harmless only if cleanup is idempotent.
- **`demo/nightly-report` (`0 3 * * *` America/New_York) hasn't run since 2026‑12‑07,** so three nights are missing. Even that run was created at 17:36 rather than 3 AM, so it was probably triggered by hand. `version.cron_on` is also null.
- **Fix:** Check which processes run pg-boss's scheduling, and that exactly one effective scheduler is active. Then confirm that the nightly-report job actually gets created at 08:00 UTC.

### 🟡 5. Minor items
- **`demo/webhooks`:** 40 failures with `ECONNREFUSED 10.0.0.5:443` all happened on 2026‑12‑05 between 17:36 and 18:15. Recent jobs (15:36, 16:36, 17:36 today) succeed, so this was an old outage. Re-queue those 40 if the webhooks still need to be sent.
- **`demo/legacy-export`:** This queue was created in October and has no jobs. It's probably unused and can be deleted with `deleteQueue`.
- **No dead-letter queues:** No queue has one configured, so failed jobs are easy to miss. Consider adding a dead-letter queue to at least corpus-fill, album-sync and webhooks.
- **`demo/email` is healthy:** About 3 jobs an hour, all completed, each starting within 1s of being created.

**What to do first:** Get supervision running (#1), raise album-sync's timeout (#2), then add retry delays to corpus-fill (#3). All the job payloads (`data`) are null, so I couldn't tell which specific items failed.
