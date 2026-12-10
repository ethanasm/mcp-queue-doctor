I'm almost done checking the database. Here's what I found.

---

# What's wrong with your job queue

The workers are mostly keeping up: nothing is backed up waiting to run. The real problems are **jobs that failed permanently and nobody re-ran, one stuck job, and two schedules that are misbehaving.** Several of these started between about 15:48 and 16:30 UTC today, so it looks like one thing happened around then (a deploy, a crash or a network problem).

## 🔴 Urgent

### 1. 45 payment webhooks failed and were never re-run
- **Evidence:** 45 jobs in `app/payment-webhooks` are `failed`, all created between 15:48 and 15:54 UTC, each after 3 attempts (`retry_count = 2`). Normal traffic (2 per minute) kept completing before, during and after that window, so this was an extra batch of 45 that all failed.
- **Errors:** 36 × `ETIMEDOUT connecting to ledger-proxy.internal:8443`, 5 × `HTTP 400 invalid signature`, 4 × `TypeError: Cannot read properties of null (reading 'amount')`.
- **Why it's bad:** the queue has no dead-letter queue and no retry delay (`retry_delay = 0`, no backoff). All 3 attempts happened within about 30 seconds, during a ledger-proxy outage that lasted several minutes. These jobs are done as far as pg-boss is concerned, and their `data` is `null` in the job table, so I can't tell from here which payments they were.
- **What to do:**
  1. Find these 45 payments from your webhook provider's delivery log or your request logs, and replay them. The 36 timeouts should succeed now.
  2. Look into the 5 signature errors and the 4 `null.amount` errors separately. Those are bugs or bad payloads, and retrying won't fix them.
  3. Change the queue settings to `retryLimit: 5+`, `retryDelay: 30`, `retryBackoff: true`, and add a `deadLetter` queue, so the next outage doesn't lose jobs.

### 2. `app/inventory-sync` stopped running at 15:45 UTC
- **Evidence:** the schedule `*/15 * * * *` still exists, and there was a run every 15 minutes until 15:45. Since then there have been none, so about 8 runs are missing (it was 17:58 when I checked).
- **Not a full scheduler outage:** `app/invoice-pdf` is still being created on time, so scheduling as a whole still works. I couldn't find the cause in the database.
- **What to do:** check what changed around 15:45–16:00: deploys, whether a `work()` or `schedule()` call was removed, or app logs from the process that handles schedules. Run a manual inventory sync to catch up.

## 🟠 Fix today

### 3. `app/invoice-pdf` has been running twice since 16:30
- **Evidence:** at 16:30, 17:00 and 17:30 there are two completed jobs each, created about 200 ms apart. At 16:00 there was only one.
- **Likely cause:** a second process started scheduling at about the same time inventory-sync stopped, so two instances now create the same scheduled job without anything removing the duplicate.
- **Why it matters:** customers may be getting duplicate invoices. Check that, and make sure only one instance runs the scheduler, or make the job idempotent (for example with a `singletonKey` per period).

### 4. One `video-transcode` job is stuck
- **The job:** `ff47364f-2a45-44a8-859d-4803e7ac7d28` is still `active`, but its last heartbeat was at 15:58, over 2 hours ago. The heartbeat is supposed to come every 60 s, and the other 6 transcode jobs are sending theirs normally.
- **Likely cause:** the worker running it died around 15:58, the same time as the other problems. pg-boss should have failed and retried it after a missed heartbeat, but it hasn't.
- **Background maintenance may not be running:** `monitor_on` and `maintain_on` are empty for every queue, and every queue's counters are 0 even though there are active and failed jobs. Check that at least one instance runs pg-boss with supervise/maintenance turned on.
- **Otherwise:** pg-boss won't reclaim this job until it hits its 8-hour expiry (around 21:58 UTC). Cancel or retry it by hand if you don't want to wait.

## 🟡 Not urgent, but worth fixing

5. **The `app/search-index` time limit is too short.** The limit is 300 s, but successful runs take 161 s at the median and 255 s at the 99th percentile, with the longest at 258 s. 18 jobs failed with `job expired`, and they all ran about 287–300 s. Raise `expireInSeconds` to about 900. The other 12 failures were `ECONNRESET` errors from OpenSearch.
6. **240 `app/sms-notify` failures from Dec 4 were never re-run.** They all failed with `HTTP 503` from the SMS gateway between 17:58 and 18:38 UTC, and the queue has been fine since. Decide whether those messages still matter. If they do, replay them soon: they'll be cleaned up when the 14-day retention runs out (around Dec 18).
7. **No queue has a dead-letter queue, and none has a retry delay.** This is why #1 and #6 lost jobs. Change it for every queue that matters, starting with payments.
8. **Small things that are probably fine:**
   - 22 `avatar-resize` failures (HEIC images, files over 50 MB, corrupt JPEGs) are bad uploads. Validate them before queueing, since retrying won't help.
   - 600 `catalog-backfill` jobs cancelled on Dec 8 look intentional.
   - The `app/export-v1` queue has no jobs at all; delete it if it's no longer used.

**Caveats:** I could only read the database, not app logs or deploy history. The idea that one event around 16:00 caused #2, #3 and #4 comes from the timing, not from proof. Since `data` is `null` on the jobs I looked at, I couldn't check whether any failed job was later re-sent and succeeded.
