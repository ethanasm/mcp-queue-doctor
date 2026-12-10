I've checked job states, failures, schedules, active jobs and queue settings. Here's what I found.

# Your pg-boss queue: 3 problems to deal with today, 3 to fix this week

Most of the queue is healthy. 18 queues are processing steadily, nothing is stuck waiting, the scheduled jobs are mostly on time, and the `warning` table is empty. Below is what isn't healthy, most urgent first. The database clock read **2026-12-10 17:55 UTC** when I checked.

## 🔴 Fix now

**1. 45 payment webhooks failed for good and won't be retried**
- **When:** all 45 failed between 15:46 and 15:52 today. Each used up all its retries (`retry_count = 2`).
- **Why:**
  - **36** timed out reaching the ledger: `ETIMEDOUT connecting to ledger-proxy.internal:8443`. That looks like a ledger-proxy outage of about 6 minutes.
  - **5** got `HTTP 400 invalid signature`.
  - **4** hit a code bug: `TypeError: Cannot read properties of null (reading 'amount')`.
- **Why it's urgent:** the queue has `retry_delay = 0` and no backoff, so all 3 attempts happened within seconds and ran out before the outage ended. It also has no `dead_letter` queue. Jobs completed normally again from 16:00 (about 120 per hour), so the outage is over, but nothing will retry these 45 by itself. That's 45 payment events your system hasn't processed.
- **I couldn't confirm whether they were resent:** the `data` column on these jobs is empty, so I couldn't match them to later completed jobs.
- **What to do:**
  - Resend the 36 timeouts, either with `boss.retry(name, ids)` or by replaying them from your payment provider.
  - Look into the 4 null-`amount` events. That's a bug: those payloads have no `amount`, and the handler should check for it.
  - Check the 5 signature failures for a webhook-secret mismatch or rotation.
  - Then change the queue settings to something like `retryLimit: 5–10, retryDelay: 30, retryBackoff: true, deadLetter: 'app/payment-webhooks-dlq'`, so a short outage can't throw jobs away again.

**2. `app/inventory-sync` has missed about 8 scheduled runs**
- **What:** the schedule is `*/15 * * * *`, but the last job was created at **15:45**. Nothing was created for 16:00 through 17:45, about 2h10m.
- **Why it's not the whole scheduler:** `app/invoice-pdf` (`*/30`) ran on time at 17:30. Every inventory-sync run before 15:45 completed in about 40 seconds with no errors. So the problem is only with this schedule.
- **What to do:**
  - Check whether something unscheduled it or whether the process that owns it changed in a deploy around 15:45.
  - Check your app logs for errors when the schedule fires.
  - Once it's fixed, run one sync by hand to catch up.

**3. A video transcode job has a dead worker but still shows as active**
- **What:** job `f344f4b5-cf3c-4ec1-bc58-82f9ae7d8dde` started at 13:55. Its last heartbeat was at **15:55**, 2 hours ago, though the queue expects one every 60 seconds. The other 6 active transcode jobs and all 4 ML-training jobs are heartbeating normally.
- **Why it matters:** pg-boss hasn't failed it, so it holds a worker slot and won't be retried until it expires at 8 hours, around **21:55**. That's 6 more hours of delay for that video.
- **What to do:**
  - Find out which worker died around 15:55.
  - Fail the job now (`boss.fail('app/video-transcode', id)`) so it retries.
  - Check that pg-boss's maintenance/supervision is running. Every queue has `monitor_on = null` and the queue stats columns are all 0 even though 11 jobs are active. That suggests the stats/maintenance loop isn't running, which would explain why the stale heartbeat wasn't caught.

## 🟡 Fix this week

**4. The `app/search-index` time limit is too tight**
- The limit is 300 seconds. Successful runs take 161 seconds at the median, 242 seconds at the 95th percentile, and up to 258 seconds.
- 18 jobs since yesterday failed with `job expired`. They hit the 300-second limit after a median of 287 seconds.
- Another 12 failed with `ECONNRESET opensearch.internal:9200`.
- **What to do:** raise `expireInSeconds` to about 600–900, and add retry backoff for the OpenSearch connection resets.

**5. 240 SMS jobs from Dec 4 are still failed**
- They all got `HTTP 503 from api.sms-gateway.example` between 17:55 and 18:35 on Dec 4, a gateway outage. SMS jobs succeeded again from 20:55.
- These have the same problem as the webhooks: 3 quick attempts with no delay between them.
- **What to do:** decide whether these messages are still worth sending after 6 days. If not, accept them as lost. Either way, give this queue retry backoff too.

**6. All queues share the same retry settings: 2 retries, no delay, no dead-letter queue**
- This is the underlying cause of #1 and #5. Short outages turn into permanent failures.
- **What to do:** set a retry delay with backoff on every queue that calls an outside service, and add dead-letter queues to the important ones.

## ⚪ Low priority, just so you know
- **`app/avatar-resize`:** 22 failures, all from bad uploads (HEIC files, corrupt JPEGs, files over 50MB). They failed without retrying, which is correct. Consider rejecting these at upload time.
- **`app/catalog-backfill`:** 600 jobs were cancelled on Dec 8 and 200 completed. That's probably deliberate; just confirm.
- **`app/export-v1`:** this queue has no jobs and no workers (the `subscription` table is empty). If it's no longer used, delete it.
- **`app/reports-quarterly`:** only 2 runs so far. The next one is Jan 1 at 06:00 UTC, which is expected.

**Order to work in:** resend the payment webhooks (#1), restart inventory-sync (#2), fail the stuck transcode job and check that maintenance is running (#3). After that, update the retry settings.
