I found two critical problems, three warnings, and two items that are just history. The tool connected to your pg-boss database (v12-era schema 37, which it has been tested against) and read it without changing anything.

## 🔴 Critical

### 1. `demo/corpus-fill`: a retry storm caused by an upstream quota (it has stopped for now)
- **What happened:** 140 failures in under 3 minutes (15:38–15:41 UTC today), peaking at 50 per minute.
- **Main error:** 128 of them (91%) are `HTTP 429 Too Many Requests from api.example.com (daily quota exceeded)`. This is one fault repeated many times: each retry used up more of the quota.
- **Second error:** The last 12 failures are `TypeError: Cannot read properties of undefined (reading "tracks")`. These jobs used all their retries (2/2). My guess, which I haven't confirmed, is that the handler reads `.tracks` from a response without checking it succeeded, so a rate-limited or error response crashes it. Even if that's wrong, it's a real code bug.
- **Urgency:** No failures for about 2 hours, but it will happen again the next time the quota runs out.
- **What to do:**
  - **Don't bulk-retry these jobs** until the quota has reset. Doing so would just start a second storm.
  - Find out when the api.example.com quota resets, and resume after that.
  - Add a cooldown in the client: after N 429s in a row, stop calling for a while instead of letting every job retry.
  - Fix the `.tracks` access so it checks the response first.

### 2. `demo/image-resize`: 3 jobs left behind by a dead worker
- **What's wrong:** 3 jobs have been `active` for about 4–4.3 hours, and none has sent a heartbeat for about 3 hours. Each job's expiry is 900s (15 minutes).
- **Evidence:** In job `4b1be32c…`, `retryCount` is 0 of 2 and `output` is null. The worker that took these jobs almost certainly died (OOM, killed, or its container was replaced).
- **The more worrying part:** These jobs are about 4 hours past their 15-minute expiry. pg-boss's maintenance should have put them back in the queue (or failed them) long ago, so maintenance may not be running. If so, every queue will build up jobs like these. Cron itself is working, because `demo/cleanup` fires every hour, so check maintenance specifically: is `supervise` turned off, or is it only enabled in a process that isn't running?
- **What to do:**
  1. Check whether any worker is consuming `demo/image-resize`.
  2. Check that maintenance is running.
  3. Once maintenance is fixed, let it reclaim the jobs. Only fail the rows by hand if you're sure no worker holds them; otherwise the job could run twice.

## 🟠 Warnings

### 3. `demo/nightly-report` has missed its runs
- **What's wrong:** The schedule is `0 3 * * *` (America/New_York), but the last job was created on **Dec 7**. That means the Dec 8, 9 and 10 runs were all missed, not just the "10h late" the summary reports. That Dec 7 job was also created at 17:38 UTC rather than 08:00, so it may have been added by hand.
- **Why it's specific to this report:** The schedule still exists in pg-boss, and cron is firing other jobs. So check the process that should run this schedule: is it still registering it at startup?
- **What to do:** After that, add one run by hand to confirm the handler still works.

### 4. `demo/album-sync` jobs are being killed at their time limit
- **What's wrong:** All 9 recent failures ran for 58–60s, right at the queue's 60s expiry. The handler isn't erroring on its own; pg-boss is cutting it off.
- **What to do:**
  - Give the handler its own time budget below 60s so it stops cleanly and keeps what it has done.
  - Process the oldest items first, so cut-off runs still work through the whole backlog over time.
  - Or raise `expire_seconds` if the work really needs more than 60s.

### 5. `demo/cleanup` runs twice every hour
- **What's wrong:** Every hourly run from 13:00 to 17:00 produced 2 jobs instead of 1. This usually means the schedule or worker is being registered twice in one process. Hot reload or instrumentation hooks calling your startup code twice are the usual causes.
- **What to do:** Make registration safe to call more than once (skip it if it already happened), and make sure the cleanup handler is safe to run twice, because it already has been.

## ℹ️ Not broken

- **`demo/webhooks` has 40 failed rows:** None of them failed in the last 24 hours. They're old history kept for the queue's 14-day retention period. Ignore them unless your alerting counts failed rows with no time limit (in which case, limit it by when the job finished).
- **`demo/legacy-export`:** No jobs for at least 14 days and no schedule. That's fine if it only runs on demand. If work should be arriving, check whatever enqueues it rather than the worker.

## Suggested order
1. **Maintenance:** Find out why it isn't reclaiming expired jobs (#2), since that could affect every queue.
2. **Corpus-fill (#1):** Hold off on retries until the quota resets, then add the 429 cooldown and the `.tracks` fix.
3. **Nightly report (#3):** Get it running again; three daily reports have already been missed.
4. **Cleanup (#5), then album-sync (#4).**
