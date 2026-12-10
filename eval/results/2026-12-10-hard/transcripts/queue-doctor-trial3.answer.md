Five things are wrong. Two need attention today: payment webhooks that failed for good, and a cron schedule that stopped firing two hours ago. The tool's own ranking gets some of this wrong, so this list is my re-ranking from the raw data.

## 1. 🔴 Urgent: 45 payment webhooks failed and won't be retried
- **What happened:** `app/payment-webhooks` had a burst of 45 failures between 15:35 and 15:41 UTC. Every job I checked ran out its retries (`retryCount 2 / retryLimit 2`). The queue has **no dead-letter queue**, so these webhooks are just sitting as failed rows. Nothing will pick them up again on its own.
- **The errors (from `failed_jobs`):**
  - 36 × `ETIMEDOUT connecting to ledger-proxy.internal:8443`. This looks like a short ledger-proxy outage, and it has stopped: there have been no failures since 15:41 and 2,880 jobs completed in the last 24h.
  - 5 × `HTTP 400 invalid signature`
  - 4 × `TypeError: Cannot read properties of null (reading 'amount')`
- **What to do:**
  1. Check whether ledger-proxy had an outage around 15:35.
  2. Confirm the handler is idempotent (safe to run twice), then re-enqueue the 36 timeout jobs.
  3. **Don't retry the other 9 yet.** Running them again will fail the same way. The `amount` error is a handler bug: the payload is null or has a different shape than the code expects. Use `job_detail` on those jobs to see the payload. The signature failures mean either a secret or key mismatch, or webhooks that really are invalid.
  4. Add a dead-letter queue and a retry backoff to this queue so the next burst isn't lost.

## 2. 🔴 Urgent, and the tool missed it: `app/inventory-sync` stopped firing at 15:30
- The schedule is `*/15 * * * *`, but the last run was at **15:30 UTC**. The newest job in the queue is also from 15:30. The tool expected a run at 17:30, so about **8 runs have been missed** (15:45 through 17:30).
- `schedule_status` and `missed_schedules` both report this as `missed: false`, which is clearly wrong given their own timestamps. Don't trust that check for now.
- **What to do:** Check that the process that owns this schedule is running. In pg-boss, cron jobs only fire while some instance is running its scheduler. Check whether a deploy around 15:30 dropped the `schedule()` call. The other schedules are still firing (invoice-pdf ran at 17:30), so the scheduler as a whole looks alive. That points to something specific to this one schedule.

## 3. 🟠 Warning: `app/invoice-pdf` runs twice on each schedule tick
The 16:30, 17:00 and 17:30 runs each created 2 jobs. That usually means the schedule or worker is registered twice in one process (hot reload and startup hooks are common causes). Make the registration happen only once. Also check whether customers got duplicate invoices, because the last three runs did their work twice.

## 4. 🟠 Warning: `app/search-index` jobs hit their 300s time limit
18 of 30 recent failures ran 286–295s, right up against the 300s expiry. pg-boss is cutting them off mid-run; the handler itself isn't crashing. Either give the handler its own time budget under 300s so it stops cleanly, or raise `expire_seconds` if the work really takes longer.

## 5. 🟡 Low: one abandoned video-transcode job (the tool rates this "critical")
- The tool reports 6 stuck jobs, but only **one** is actually stuck: `6e825724-…`. Its worker stopped checking in about 2h ago (it reports a regular "heartbeat"), so that worker is almost certainly dead. The other 5 are still checking in every 30–50s, so they're just long transcodes.
- pg-boss will reclaim that job when its 8h expiry runs out, around 21:45 UTC, and retry it (it has used 0 of 2 retries). Only fail it by hand if it can't wait, and only once you're sure no worker holds it.
- It's worth finding out why that worker died (out of memory, or a container replaced mid-job?).

## Not problems
- **`app/ml-training`:** 4 jobs have been running for 3–6h, but all are checking in within the last minute, well inside their 12h limit. They're slow, not stuck. The tool says it has no heartbeat data for this queue, which is wrong: the data is there and current.
- **`app/sms-notify`:** the 240 failed rows are old. None failed in the last 24h, and pg-boss keeps finished rows for 14 days.
- **`app/export-v1`:** has had no jobs for at least 14 days. That's fine if it only runs on demand. If work should be arriving, check the code that enqueues it, not the worker.
- **`app/avatar-resize`:** 22 failures in 24h against 1,440 completions. The tool didn't flag it, but it's worth a quick look.

Two caveats: log correlation isn't set up, so none of this is checked against your application logs. And since the schedule check missed a stopped cron, I wouldn't rely on it to catch the next one.
