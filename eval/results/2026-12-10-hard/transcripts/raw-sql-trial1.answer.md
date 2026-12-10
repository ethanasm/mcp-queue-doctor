I found two urgent problems, one with a deadline tomorrow, and a few smaller ones. Everything below comes from read-only queries against the `pgboss` schema (pg-boss schema version 37). I changed nothing. Times are UTC, and "now" was 17:41 on 2026-12-10.

## 🔴 Urgent

**1. 45 payment webhooks failed for good at 15:30–15:37 today, and nothing will retry them.**
- **What failed:** 36 jobs failed with `ETIMEDOUT connecting to ledger-proxy.internal:8443`, which looks like a 5–6 minute ledger-proxy outage. Payment webhooks before and after that window completed normally.
- **Why they weren't recovered:** the queue has `retry_delay=0`, `retry_backoff=false` and `retry_limit=2`. All 3 attempts ran within about 30 seconds of each other, inside the outage, so every job used up its retries (`retry_count=2`). There's no `dead_letter` set, so nothing caught them.
- **Not caused by the outage:** 5 jobs failed with `HTTP 400 invalid signature` and 4 with `TypeError: Cannot read properties of null (reading 'amount')`. Retrying these will fail again.
- **Payloads:** `data` is NULL on every one of these jobs, so I couldn't check which payments they were.
- **What to do now:** retry the 36 timeout jobs (pg-boss `retry()` with their ids, or recreate them). Before that, make sure your handler won't double-post a payment that already went through. Look into the 9 others by hand.
- **Prevent it:** turn on `retryBackoff: true` and set a real `retryDelay` (e.g. 10–30s) with a higher `retryLimit`. Add a `deadLetter` queue for this queue.

**2. A video-transcode job looks hung, and the missed heartbeats haven't failed it.**
- **The job:** `8f74f383-c895-4bdc-9473-223bdd9c0474` is still `active`. Its last heartbeat was at 15:40, over 2 hours ago, even though `heartbeat_seconds=60`. The other 6 active transcodes heartbeat normally.
- **Why it's odd:** pg-boss maintenance is running (`bam_on` was 17:40, and search-index jobs are being expired on time), yet this job wasn't failed for missing its heartbeats.
- **When it clears on its own:** unless something steps in, it stays `active` until its 8-hour expiry at about 21:40 and holds a worker slot until then.
- **What to do:** check whether that worker process is still alive. Then cancel or fail the job yourself and look into why the heartbeat check didn't fire.

**3. inventory-sync stopped running after 15:30.**
- **The evidence:** it's scheduled `*/15 * * * *` and ran every 15 minutes, 96 runs back to 15:45 yesterday. The last job was created at 15:30 today, so 8 runs have been missed.
- **Cron is working:** `invoice-pdf`, on the same scheduler, last ran on time at 17:30. The problem is specific to this schedule, not the cron system as a whole.
- **What to do:** check whatever registers or sends this schedule, for example a deploy at about 15:30 or a `schedule()` / `unschedule()` call. Then trigger one run by hand.
- **Timing:** it stopped at the same moment as the payment outage, which may be worth checking.

## 🟠 Deadline about 24h away

**4. 240 SMS messages from Dec 4 were never sent, and their failed records get deleted soon.**
- **What happened:** all 240 `sms-notify` jobs created between 17:40 and 18:20 on Dec 4 failed with `HTTP 503 from api.sms-gateway.example` and used up their retries.
- **The deadline:** `deletion_seconds` is 7 days, so these records should be purged starting around **2026-12-11 17:40**.
- **What to do:** decide whether these messages still matter, given they're 6 days old. If they do, retry them or copy them out before then.

## 🟡 Fix soon

**5. search-index jobs are timing out on their own expiry limit.**
- **The numbers:** `expire_seconds` is 300, but successful runs take 161s at the median, 242s at the 95th percentile and up to 258s.
- **The result:** 18 failures are `job expired`, and the remaining 12 are `ECONNRESET opensearch.internal:9200`.
- **What to do:** raise the expiry to around 900s, or add a heartbeat.

## ⚪ Low priority, worth checking

- **catalog-backfill:** 600 of 800 jobs were cancelled on Dec 8, and only 200 completed. Check that this was intentional and the backfill isn't just three-quarters done.
- **avatar-resize:** 22 failures caused by bad input (HEIC files, images over 50MB, corrupt JPEGs). These need input validation, not retries.
- **reports-quarterly:** the last run took 720s against a 900s expiry. If it grows, the Jan 1 run could time out.
- **export-v1:** this queue has no jobs and no schedule. It's probably left over and can be removed.

**Order of work:** first get the payment webhooks retried and fix their retry settings. Next, deal with the hung transcode job and the stopped inventory-sync. Make a call on the SMS jobs before tomorrow at 17:40.
