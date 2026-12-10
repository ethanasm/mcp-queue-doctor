I found one critical problem and four warnings. Several of them start between about 15:44 and 16:30 UTC, so they may share a cause.

## 🔴 Critical: a video-transcode job's worker is dead

- **Job:** `2d5c00ba-3623-4fe1-b5f1-34781f79e02c` in `app/video-transcode`. It started at 13:53 UTC and has been active for 4 hours.
- **How I know:** the worker's last heartbeat was 2 hours ago, around 15:53. The process holding the job is almost certainly gone (killed, out of memory, or its container was replaced). The other 5 long-running transcode jobs are still sending heartbeats, so they're just slow.
- **Why it matters:** this queue's expiry is 8 hours (28800s), so pg-boss won't reclaim the job until about 21:53 UTC. That's roughly 4 more hours of a job that isn't progressing. After that it gets retried (retry count 0 of 2).
- **What to do:**
  1. Confirm no live worker holds it: `SELECT id, started_on, heartbeat_on FROM pgboss.job WHERE name='app/video-transcode' AND state='active';`
  2. If you can wait, let maintenance reclaim it at expiry.
  3. If it has to clear sooner, fail the row by hand. Only do this once you're sure the worker is dead, or the job will run twice.
- Also find out what killed the worker around 15:53, for example an out-of-memory kill or a deploy.

## 🟠 Warnings

**1. `app/inventory-sync` stopped firing about 2 hours ago (urgent; the data is going stale)**
- This schedule should run every 15 minutes (`*/15 * * * *`), but it last ran at 15:45 UTC, so about 7 runs have been missed.
- pg-boss's scheduler itself is working: `app/invoice-pdf` fired on time at 17:30. So the problem is specific to this one schedule, not a stopped scheduler.
- There are 96 rows sitting in this queue. Check whether a queue policy (singleton or throttling) is quietly dropping new runs because of that backlog. Also check whether a deploy around 15:45 changed or removed this schedule's registration.

**2. Retry storm in `app/payment-webhooks` (45 failures, 15:44–15:50 UTC)**
- 36 of the failures (80%) were `ETIMEDOUT connecting to ledger-proxy.internal:8443`. That's one fault repeated many times: either `ledger-proxy` was unreachable or there's a network or transport problem.
- The storm has stopped; there have been no failures since 15:50. Check that `ledger-proxy` is healthy, then retry the timed-out jobs. Add a bounded in-client retry so short network blips don't reach the queue.
- **Don't retry all 45 blindly.** Two smaller groups are real bugs that retrying won't fix:
  - 5 × `HTTP 400 invalid signature`: this looks like a webhook signing or secret problem.
  - 4 × `TypeError: Cannot read properties of null (reading 'amount')`: some payloads are missing a field your handler doesn't guard against.

**3. `app/invoice-pdf` is running twice per tick**
- The 16:30, 17:00 and 17:30 ticks each produced 2 jobs. This usually means the schedule or worker is registered twice in one process (common causes are hot reload, instrumentation hooks, or a startup entry point that runs twice). It began after about 16:00, which fits a restart or deploy in that window.
- Make the registration safe to call twice. Also check whether invoices were generated or sent twice for those three ticks.

**4. `app/search-index` jobs are cut off at their time limit**
- 18 of 30 recent failures ran 286–295 seconds against a 300-second expiry, so pg-boss is reclaiming them mid-run. The handler isn't crashing, and retrying won't help.
- Fixes:
  - Give the handler its own time budget below 300 seconds so it stops cleanly.
  - Process the oldest items first, so a cut-off run still works through the backlog over time.
  - Or raise the expiry if the work really needs longer.

## ℹ️ Not actually problems
- **`app/sms-notify` shows 240 failed jobs**, but none failed in the last 24 hours. They're old rows that pg-boss keeps for 7 days before deleting. Ignore them unless your alerts count failures without a time limit.
- **`app/export-v1` has had no jobs for at least 7 days.** That's fine if it only runs on demand. If you expect work there, check whatever is supposed to be sending jobs to it.

## A likely common cause
Several problems start in the same window:
- the payment-webhooks storm (15:44–15:50)
- inventory-sync's last run (15:45)
- the transcode worker's last heartbeat (about 15:53)
- the first duplicated invoice-pdf tick (16:30)

That pattern fits a deploy or infrastructure event around 15:45–16:30 UTC: a network blip to `ledger-proxy`, worker containers being replaced, and the app restarting in a way that registered invoice-pdf twice and dropped inventory-sync. This is my inference from the timing, not something I've confirmed. Checking your deploy and infrastructure history for that window is the quickest way to tie it together.

**Suggested order:** fix inventory-sync and invoice-pdf first (they're actively causing harm every 15 and 30 minutes), then clear the dead transcode job, then retry the payment webhooks that only timed out, then search-index.
