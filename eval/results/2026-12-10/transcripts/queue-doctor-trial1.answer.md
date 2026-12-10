Your queue has **two critical problems and three warnings**. Two of the findings are informational and don't need action. Everything below comes from pg-boss's own tables (schema v37, verified). I didn't change anything.

## 🔴 Critical

### 1. `demo/corpus-fill`: repeated failures from an upstream rate limit
- **What happened:** 140 jobs failed in under 3 minutes (15:35–15:37 UTC), up to 50 a minute.
- **Cause:** 128 of the 140 (91%) failed with `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`. It's one fault repeated many times, not many separate faults.
- **Second bug:** 12 jobs failed with `TypeError: Cannot read properties of undefined (reading "tracks")`. Your handler probably isn't checking for a missing or error response body. Fix this separately.
- **What to do:**
  - Stop sending jobs to this queue until the quota resets.
  - Find out when api.example.com resets the daily quota, and resume then.
  - Add a cooldown in the client: after several 429s in a row, pause all calls instead of letting each job retry on its own.
  - **Don't bulk-retry the failed jobs yet.** The quota is still used up, so you'd just get the same failures again.

### 2. `demo/image-resize`: 3 jobs held by a worker that's gone
- **What happened:** 3 jobs have been "active" for 4.0–4.3 hours. Their expiry is 900s (15 minutes), and their workers last sent a heartbeat about 3 hours ago.
- **Likely cause:** The worker died without shutting down cleanly (crash, out of memory, or a container replaced mid-job). For example, job `2a23f9d4…` started at 13:15 UTC, sent heartbeats for about an hour, then stopped.
- **Possibly bigger problem:** These jobs are about 4 hours past their expiry and pg-boss still hasn't reclaimed them. That suggests **pg-boss maintenance isn't running**. If so, expired jobs will pile up in every queue, not just this one.
- **What to do:**
  1. Confirm no worker is alive and handling `demo/image-resize`.
  2. Check that some process is running pg-boss with maintenance turned on (it shouldn't be disabled in the config).
  3. Once maintenance is running again, it should reclaim these jobs and retry them (`retryLimit` is 2).
  4. Fail the rows by hand only if you're sure no worker holds them. Otherwise the same job could run twice.

## 🟠 Warnings

### 3. `demo/album-sync`: jobs cut off at the 60s expiry
All 9 recent failures ran 58–60 seconds, which is the queue's 60s limit. pg-boss is cutting the handler off mid-run, so the error message it reports is a side effect, not the real cause. Retrying won't help. Either give the handler a time budget under 60s (save partial progress, process the oldest items first) or raise the queue's expiry to cover how long the work really takes.

### 4. `demo/cleanup`: each hourly run happens twice
The last 5 hourly runs (13:00–17:00 UTC) each created 2 jobs. That usually means the schedule or worker is registered twice in one process; hot reload and instrumentation hooks are common causes. Make registration safe to call twice, and check whether the cleanup handler can safely run twice in a row, because it already has.

### 5. `demo/nightly-report`: hasn't run since Dec 7
Its schedule is `0 3 * * *` (America/New_York), so it should have run at 08:00 UTC today. The last job was created on **Dec 7 at 17:35 UTC**, which isn't 03:00 New York time, so that run may have been started by hand. If so, the schedule may have stopped firing even earlier. The cron system itself is working, because `cleanup` fires every hour. So the problem is specific to this schedule.
- One job is still sitting in this queue. Check whether it's blocking new runs (for example, a singleton or throttling setting), and whether the code that registers this schedule still runs at startup.

## ℹ️ Informational (no action needed)
- **`demo/webhooks`** has 40 failed jobs, but none failed in the last 24 hours. They're old history that pg-boss keeps for 14 days. If an alert or dashboard counts them, limit it to jobs that finished within a recent time window.
- **`demo/legacy-export`** has had no jobs for at least 14 days. That's fine if it only runs on demand. If work should be arriving, check the code that adds jobs to it.

## Suggested order
1. Pause `corpus-fill` and leave its failed jobs alone (no retries).
2. Check whether pg-boss maintenance is running. This affects `image-resize` and possibly other queues.
3. Fix the `nightly-report` schedule so tomorrow's 08:00 UTC run happens.
4. Fix the duplicate registration for `cleanup` and the time limit for `album-sync`.
