There are five real problems and two things that only look like problems. The most urgent is a dead video-transcode job. The one I'd fix first is the payment-webhooks failures, because nothing will bring those jobs back on its own. Pg-boss itself looks healthy: the database is reachable, the schema (v37, pg-boss 12.x) is recognised, and 13 of your 18 queues are fine.

## 1. 🔴 Critical: a video-transcode job's worker is dead
- **Job `10017b56-…`** in `app/video-transcode` has been active for 4h, but its worker last checked in 2h ago (about 15:57 UTC). Workers are set to check in every 60s, so the process holding it is gone, most likely killed, out of memory, or replaced mid-job.
- The other 6 long-running jobs in that queue and the 4 in `app/ml-training` all checked in within the last minute. They're slow, not stuck, so leave them alone.
- **It will clear itself, just late.** The queue's 8h timeout releases the job at about 21:57 UTC, about 4 hours from now. It has used 0 of its 2 retries, so pg-boss will then run it again.
- **What to do:** confirm that worker is really gone, and check that pg-boss's background cleanup ("maintenance") is running, since that's what releases timed-out jobs. If it can't wait 4 hours, you can mark the job failed by hand. Only do that once you're sure no worker still has it, or the job will run twice.

## 2. 🟠 Fix first: 45 payment-webhook jobs failed for good, with nowhere to go
- 45 jobs failed between 15:47 and 15:53 UTC. All 45 used up both retries.
- **Main cause:** 36 of them hit `ETIMEDOUT connecting to ledger-proxy.internal:8443`, so the ledger proxy was unreachable for about 6 minutes.
- **Two smaller faults that retrying won't fix:**
  - 5 failed with `HTTP 400 invalid signature`.
  - 4 failed with `TypeError: Cannot read properties of null (reading 'amount')`, which is a handler bug when the incoming data has no amount.
- **Why it matters:** the queue has no dead-letter queue (where pg-boss puts jobs that run out of retries), so these payment events are just sitting in `failed` state. They'll be deleted after 7 days.
- **What to do:**
  1. Check whether ledger-proxy is healthy now. Failures stopped at 15:53, which suggests it recovered.
  2. Re-queue the 36 timeout jobs.
  3. Look into the 9 signature and null-amount failures separately.
  4. Add a dead-letter queue and a short retry on a fresh connection inside the HTTP client.
- **One oddity:** every failure took exactly 30s, even the 400s and TypeErrors, which should fail instantly. Check whether something upstream is waiting out a 30s timeout before returning.

## 3. 🟠 inventory-sync stopped firing 2h ago
- It's scheduled every 15 min, but its last run was at **15:45 UTC**, so about 8 runs have been missed. This is a schedule that simply stopped, not one that's failing.
- **What to do:** check that the process that registers your schedules is running and registered this one when it started. Also run `SELECT version, cron_on FROM pgboss.version;` to see whether pg-boss's scheduler is still running.
- The other two schedules are still firing, so the scheduler as a whole probably isn't down. The cause is more likely specific to inventory-sync's registration.

## 4. 🟠 invoice-pdf is running twice per scheduled slot
- The 16:30, 17:00 and 17:30 slots each created 2 jobs. That usually means the schedule or worker is registered twice in the same process (hot reload and startup hooks are common causes).
- **What to do:** make registration safe to call twice, and check that generating invoice PDFs twice causes no harm. Some invoices have already been processed twice.
- It started around 16:30, which could be a restart right after the 15:45–16:00 events (see below).

## 5. 🟠 search-index jobs are being cut off at their 5-minute limit
- 18 of 30 recent failures ran 286–295s, right up against the queue's 300s limit. Pg-boss is ending them mid-run; the handler isn't crashing. Retrying won't help.
- **What to do:** either give the handler its own time budget under 300s (for example, stop at about 240s and save progress) or raise the limit with `expire_seconds`.

## Not problems
- **`app/sms-notify` has 240 failed jobs, but none from the last 24h.** These are old failures that pg-boss keeps for 7 days before deleting. A dashboard that counts every failed job will overstate this.
- **`app/export-v1` is empty after 60 days.** That's fine if it's only used on demand; otherwise check whatever is supposed to be adding jobs to it.

## Possibly one shared cause
Several of these happened within about 12 minutes:
- inventory-sync's last run: 15:45
- the payment-webhook failures: 15:47–15:53
- the transcode worker's last check-in: about 15:57
- invoice-pdf duplicates: starting 16:30

A deploy, restart or network problem around **15:45 UTC** could explain all of them: a dropped schedule, a killed worker, ledger-proxy unreachable, and a double registration on restart. I haven't confirmed this because no application logs are connected. Your deploy and infrastructure history for that window is the first thing I'd check.
