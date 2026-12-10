I found five real problems. One is urgent. The tools only read the queues; I didn't change anything.

## 🔴 Critical: a video-transcode job is held by a worker that's gone
- **Evidence:** Job `555660ec-0453-42ca-ae43-f367ee42570b` in `app/video-transcode` has been active for 4 hours, since 13:57 UTC. Its worker stopped sending heartbeats about 2 hours ago, around 15:57. The process holding it has almost certainly crashed, run out of memory, or had its container replaced. The other 5 long-running jobs in this queue are still sending heartbeats, so they're just slow, not stuck.
- **Why it matters:** The queue's expiry is 8 hours (`expireSeconds: 28800`), so pg-boss won't take the job back until about **21:57 UTC**, 4 hours from now. Until then the video won't be processed. It has used 0 of its 2 retries, so it will run again after that.
- **What to do:**
  1. Check whether any worker process is still running for this queue. Also check that pg-boss maintenance is running, since that's what takes back expired jobs.
  2. If waiting 4 more hours is fine, do nothing and let maintenance handle it.
  3. If it has to clear now, fail the row by hand, but **only after you're sure no worker still holds it.** Otherwise the job runs twice.
  4. Longer term, an 8-hour expiry means a dead worker blocks a job for up to 8 hours. Heartbeats can tell you sooner than that that a worker has died, so consider acting on them.

## 🟠 Warnings

**1. `app/inventory-sync` stopped firing at 15:45 UTC.** It's scheduled every 15 minutes (`*/15 * * * *`) and has missed about 7 runs. Cron itself is still working: `app/invoice-pdf` fired on time at 17:30. So only this schedule stopped. The likely cause is that the process that registers it, or the one that runs it, went down or restarted without registering it again. 96 rows are still sitting in this queue. Check that process, then enqueue one run by hand to confirm the handler still works.

**2. `app/payment-webhooks` had a burst of 45 failures between 15:48 and 15:54.**
- 36 of the 45 (80%) were `ETIMEDOUT connecting to ledger-proxy.internal:8443`, which looks like a network or upstream problem. Check whether ledger-proxy had an outage. Once it's healthy, retrying these jobs is usually safe, but see the next point.
- The other 9 are real bugs, and retrying won't fix them: 5 × `HTTP 400 invalid signature` and 4 × `TypeError: Cannot read properties of null (reading 'amount')`. **These are payments. Don't bulk-retry until you've confirmed the handler is idempotent** (safe to run twice).

**3. `app/search-index` jobs are being cut off at the time limit.** 18 of the 30 recent failures ran 286–295 seconds and were killed at the 300-second expiry. The job I checked shows `"job expired"` and had used all its retries (2 of 2). This queue has no dead-letter queue, so **that indexing work is dropped**. Retrying won't help because the job just runs out of time again. Either raise the expiry to fit how long the work really takes, or give the handler its own time budget below 300 seconds so it stops cleanly and saves partial progress.

**4. `app/invoice-pdf` is running twice per scheduled run.** The 16:30, 17:00 and 17:30 runs each created 2 jobs. That usually means the schedule or worker is being registered twice in the same process; hot reload and instrumentation hooks are common causes. Make registration safe to call more than once. Also check whether any customers got duplicate invoices or emails.

## ℹ️ Not actually problems
- **`app/sms-notify`:** It shows 240 failed jobs, but none failed in the last 24 hours. These are old failures that pg-boss keeps for 7 days. Nothing is broken now.
- **`app/export-v1`:** It's been empty for at least 7 days. That's fine if it's only used on demand. If work should be arriving, check whatever adds its jobs, not the worker.

## Something to check
Several of these started within about 12 minutes of each other: inventory-sync stopped at 15:45, payment-webhooks timed out from 15:48 to 15:54, and the transcode worker stopped heartbeating around 15:57. That looks like one event, such as a deploy, a node or container restart, or a network problem. I haven't confirmed it, because log correlation isn't set up. Check your deploy and infrastructure history for 15:45–16:00 UTC first; that may explain all three. You can also set the `QUEUE_DOCTOR_AXIOM_*` variables so future diagnoses include the matching application log lines.

**Priority:** first, get the transcode job going again and get inventory-sync firing again. Next, deal with the payment-webhooks failures before retrying anything. Then fix the search-index expiry and the duplicate invoice-pdf registration.
