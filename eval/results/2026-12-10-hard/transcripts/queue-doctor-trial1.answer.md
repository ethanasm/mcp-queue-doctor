Five things need attention, and the one I'd fix first isn't the one the tool ranked "critical." Nothing is down. The most serious problem is that **45 payment webhooks have failed for good**.

## 1. 🔴 Fix first: `app/payment-webhooks` — 45 jobs failed for good
- **What happened:** 45 failures between 15:30 and 15:36 UTC today, about 2 hours ago. None since then.
- **How I know they're permanent:** every failed job I looked at had used all its retries (`retryCount 2 / retryLimit 2`). They won't run again unless you re-queue them. If these are payment events, they're missing from your ledger right now.
- **There are three separate causes, and they need different fixes:**
  - **36 × `ETIMEDOUT connecting to ledger-proxy.internal:8443`**: a short outage or network problem reaching `ledger-proxy`. Check that it's healthy now, then re-queue these 36. Only do that if your handler won't charge or post twice when a job runs again.
  - **5 × `HTTP 400 invalid signature`**: retrying won't help. Look for a rotated or wrong signing secret, or for the request body being changed before the signature is checked.
  - **4 × `TypeError: Cannot read properties of null (reading 'amount')`**: a code bug where the payload or a lookup returned null. Retrying won't fix it either.
- **Something odd:** every failure I sampled took exactly 30s, including the TypeErrors and 400s, which should fail almost at once. Something else may be timing out at 30s. Worth checking.
- **Longer term:** add one retry inside the HTTP client for `ledger-proxy`, so a brief network blip doesn't use up the job's retries.

## 2. 🟠 `app/video-transcode` — one job is abandoned (not six)
- The tool calls this critical with "6 stuck jobs," but 5 of them sent a heartbeat within the last minute. Those are long jobs that are still running.
- **The real problem is one job, `047e68af-7a8d-4f5b-9830-f6ca658fb1b9`:** it started at 13:40, and its worker stopped sending heartbeats about 2 hours ago. The process was probably killed, ran out of memory, or had its container replaced.
- The expiry is 8h, so pg-boss won't take the job back until about 21:40 UTC, roughly 4 hours from now. It has retries left (0 of 2 used), so it will run again on its own then.
- **What to do:** if waiting is fine, do nothing. If it can't wait, first confirm the worker really is dead, then fail the job manually. Don't do this while a worker might still hold it, or the transcode will run twice. Also find out why the worker died, and consider a much shorter expiry so dead jobs come back sooner.

## 3. 🟡 `app/invoice-pdf` — runs twice on every scheduled run
- The 16:30, 17:00 and 17:30 runs each created 2 jobs instead of 1. The schedule or worker is almost certainly being registered twice in the same process; hot reload or instrumentation hooks are the usual causes.
- **What to do:** guard the registration so it only happens once. Also check whether customers got duplicate invoices or emails from these three runs.

## 4. 🟡 `app/search-index` — jobs are being cut off at the 300s limit
- 18 of the last 30 failures ran 286–295s, just under the 300s expiry. pg-boss is stopping them part-way, so the handler isn't actually broken and retrying won't help.
- **What to do:** give the handler its own time limit below 300s so it stops cleanly and saves its progress. Process the oldest items first. If the work really needs more time, raise the expiry.

## ✅ These look fine
- **`app/ml-training`:** the tool flags 4 jobs as possibly stuck "without heartbeat data," but its own data shows heartbeats 11–41s old. They're slow jobs that are still running.
- **`app/sms-notify`:** its 240 failed jobs all happened more than a day ago. pg-boss keeps finished jobs for 14 days, so this is history, not a current problem.
- **`app/export-v1`:** no jobs for at least 14 days. That's fine if it only runs on demand; if work should be coming in, check whatever adds jobs to it.

**Suggested order:** re-queue the 36 timed-out payment webhooks once `ledger-proxy` is healthy, then fix the signature and null-amount bugs and handle those 9 jobs. Then decide whether the dead transcode job can wait about 4 hours. Fix the double registration and the search-index time limit when you get to them.

All of this is from read-only checks; I haven't changed anything.
