I found two critical problems, three warnings, and two things that look bad but aren't. Everything here comes from read-only queries against your `pgboss` schema (v37, pg-boss 12.x, fully supported). No logs are connected, so I can see what failed but not your application's own log lines.

## 🔴 Critical

**1. `demo/corpus-fill` is hitting an upstream quota (140 failures in under 3 minutes)**
- 128 of the 140 failures (91%) are the same error: `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`. They peaked at 50 per minute between 15:37 and 15:40 UTC today.
- It's one fault repeated many times, so retrying won't help. **Don't bulk-retry these jobs.** Until the quota resets, every retry just fails again and uses up its retry budget.
- **What to do:** stop sending jobs to this queue and find out when the quota resets. Then add a cooldown to the API client: after several 429s in a row, stop calling for a set period instead of letting each job retry on its own.
- There's also a separate bug: 12 failures are `TypeError: Cannot read properties of undefined (reading "tracks")`. It may be the same 429 response being parsed as if it succeeded. Either way, the handler should check the response before reading `.tracks`.

**2. `demo/image-resize` has 3 jobs left behind by a dead worker, and they aren't being cleaned up**
- 3 jobs have been active for 4.0–4.3 hours. Their worker stopped checking in about 3 hours ago, which usually means it crashed, ran out of memory, or its container was replaced mid-job.
- **They're also about 4 hours past their 15-minute timeout and still active.** pg-boss's maintenance should have failed or retried them long ago. For example, job `7ab06e79…` started at 13:17 and should have been cleaned up by about 13:32.
- I can't tell from here why maintenance hasn't caught them. Other timeouts are working: album-sync jobs were timed out normally at 14:18. So it could be maintenance that stopped later, or something specific to this queue.
- **What to do:**
  1. Confirm no worker is still running against this queue.
  2. Check that maintenance is running: `SELECT * FROM pgboss.version;` and look at the maintenance timestamp.
  3. Only once you're sure no worker holds these jobs, fail them by hand. Doing that while a worker is still alive makes the jobs run twice.

## 🟡 Warnings

**3. `demo/album-sync` jobs are being cut off at the 60-second timeout.** All 9 recent failures lasted 58–60 seconds and say `job expired`, including after both retries (`retryCount 2/2`). The handler isn't crashing; the work just takes longer than 60 seconds, so retrying won't help. Either raise the queue's `expire_seconds` to fit how long the work really takes, or have the handler stop itself before 60 seconds and save partial progress, handling the oldest items first.

**4. `demo/cleanup` runs twice every hour.** Each hourly tick from 13:00 to 17:00 created 2 jobs. That's the usual sign of the schedule or worker being registered twice in one process, often from hot reload or an instrumentation hook calling your startup code twice. Make the registration safe to call more than once, and check that the cleanup handler doesn't do damage when it runs twice, because it already has.

**5. `demo/nightly-report` has stopped firing.** It's scheduled for `0 3 * * *` (America/New_York), so it was due at 08:00 UTC today. Its last job was on Dec 7, so it has probably missed about 3 nights. pg-boss's cron itself is working, since `demo/cleanup` fired on time at 17:00. That means something stopped this one schedule. The likely causes are a code change that dropped its registration, or the process that registers it no longer starting. Check that before the next run at 08:00 UTC tomorrow.

## ℹ️ Not actually broken
- **`demo/webhooks` shows 40 failed jobs, but none from the last 24 hours.** They're old failures pg-boss keeps for its 14-day retention period. Ignore them unless you're counting failures without a date limit.
- **`demo/legacy-export` has been empty for at least 14 days.** Nothing is scheduled to add jobs to it. If it's meant to be used only on demand, that's fine. If not, check whatever is supposed to be adding jobs.

**Order to tackle them:** stop adding corpus-fill jobs now → check whether maintenance is running and clear the image-resize jobs → fix nightly-report before 08:00 UTC → fix the album-sync timeout and the double cleanup registration.
