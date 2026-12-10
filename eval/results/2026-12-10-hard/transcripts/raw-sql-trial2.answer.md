I've finished checking the queue and am writing up what I found.

There are four problems, starting with the most urgent. Everything below comes from read-only queries on `pgboss.job`, `pgboss.queue` and `pgboss.schedule`. Database time was 17:42 UTC on Dec 10.

## 1. URGENT: 45 payment webhooks failed and won't be retried
- **What I saw:** `app/payment-webhooks` normally runs about 2 jobs a minute and almost always succeeds. Between 15:32 and 15:38 UTC (about 2 hours ago), an extra 45 jobs came in and every one failed after using all its retries (`retry_count = 2`):
  - **36:** `ETIMEDOUT connecting to ledger-proxy.internal:8443`
  - **5:** `HTTP 400 invalid signature`
  - **4:** `TypeError: Cannot read properties of null (reading 'amount')`
- **Why it matters:** The queue has no `dead_letter` set and `retry_delay` is 0, so all 3 attempts ran within about 30 seconds and the jobs are now just sitting in `failed`. Nothing will ever pick them up again. The queue's normal traffic kept succeeding the whole time, so this was a separate burst, not a full outage.
- **What to do:**
  - Check that ledger-proxy is healthy, then replay the 36 timed-out jobs (`retry(name, ids)` on the failed IDs).
  - Look at the 5 invalid-signature and 4 null-`amount` jobs before replaying them. Those look like bad or unexpected payloads rather than a temporary outage, and the null crash is a bug in your handler.
  - Going forward, set a `retryDelay` with `retryBackoff: true` so retries outlast a brief outage, and add a `deadLetter` queue.

## 2. HIGH: `app/inventory-sync` stopped about 2 hours ago, and `app/invoice-pdf` is running twice
- **What I saw:**
  - `inventory-sync` is scheduled every 15 minutes and ran without a gap for 24 hours, until the last run at 15:30. It has missed about 8 runs since, even though its schedule is still in the table.
  - Starting at 16:30, every `invoice-pdf` run is created twice, 200 ms apart: 16:30:00.000 and 16:30:00.200, and the same at 17:00 and 17:30.
- **Likely cause:** Both changes started in the same window, so something probably changed around 15:30–16:30 (a deploy, or a second process running the scheduler). Double invoice runs could mean duplicate PDFs or emails to customers.
- **What to do:** Check what was deployed then and how many pg-boss instances are running with scheduling enabled. Also check whether the duplicate invoices reached anyone.

## 3. MEDIUM, getting worse: `app/search-index` is creeping up on its 5-minute limit
- **What I saw:** The queue's timeout (`expire_seconds`) is 300. The average job time has risen steadily, about 7 seconds per hour: 75s at 18:00 yesterday, 249s now, with a peak of 258s.
- **Failures are already climbing:** 18 jobs have timed out (`job expired`) and 12 failed with `ECONNRESET opensearch.internal:9200`.
- **Outlook:** At this rate, ordinary jobs will start hitting the limit in about 6 hours and the queue will mostly fail.
- **What to do:** Find out why indexing keeps slowing down (a growing index, or a query that grows with the data). As a stopgap, raise `expireInSeconds`.

## 4. LOW: one video-transcode job looks abandoned
- **What I saw:** Job `92aa1767-a84a-4de2-aa8e-ef0794f6593a` is still `active`, but its last heartbeat was at 15:42, 2 hours ago. Its heartbeat setting is 60 seconds, and the other 6 active transcodes all checked in within the last minute.
- **Likely cause:** The worker that had it probably died. Its 8-hour timeout means it won't be reclaimed until about 21:42 at the earliest.
- **What to do:** Find out why the expected heartbeat timeout didn't fail it, then fail or retry it by hand.

## Smaller things
- **SMS failures from Dec 4:** 240 `sms-notify` jobs failed with `HTTP 503 from api.sms-gateway.example` and were never resent. They'll be deleted automatically in about 8 days, so resend them now if those messages still matter.
- **Not problems:**
  - 22 avatar-resize failures: bad input files (HEIC, over 50MB, corrupt JPEG).
  - 600 cancelled catalog-backfill jobs (Dec 8): looks intentional.
  - The empty `app/export-v1` queue.
  - The quarterly report, which isn't due until Jan 1.

Order of work: replay the payments first, then figure out the scheduler change, then the search-index slowdown.
