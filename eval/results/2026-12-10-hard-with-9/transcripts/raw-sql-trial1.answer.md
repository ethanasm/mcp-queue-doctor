I've checked the job tables, schedules and queue config and am writing up what I found.

# What's wrong with your job queue

Nothing is backed up: there are no queued or retrying jobs, and 11 jobs are running. But there are seven problems, and two need attention today. All of this comes from read-only queries against `pgboss.job`, `pgboss.queue`, `pgboss.schedule` and `pgboss.version`, taken at 17:54 UTC.

## Fix today

**1. The `app/inventory-sync` cron job stopped running two hours ago.**
- **Evidence:** It's scheduled every 15 minutes, and every slot ran in about 40 seconds up to the 15:45 run. No jobs have been created since, so the 16:00 through 17:45 runs were skipped. The schedule row is still in `pgboss.schedule`.
- **Something else changed at the same time.** Since 16:30, `app/invoice-pdf` (every 30 minutes) has been created **twice per slot**, about 200 ms apart, at 16:30, 17:00 and 17:30. Before that it was created once per slot.
- **Likely cause:** It looks like something was deployed around 16:00. A second process with scheduling turned on seems to be running, while whatever handled inventory-sync no longer does. I can't see your deploy history, so that's a guess.
- **What to do:**
  - Check which processes run `boss.start()` with scheduling on, and whether `schedule('app/inventory-sync', ...)` still gets called.
  - Run inventory-sync once by hand to catch up.
  - Check whether duplicate invoice PDFs are a problem. If they are, add a `singletonKey` or make the handler safe to run twice.

**2. 45 `app/payment-webhooks` jobs failed for good between 15:44 and 15:50 and were never replayed.**
- **Evidence:** All 45 used up their retries (`retry_count` = 2). The queue has no dead-letter queue, so they're sitting in `failed`. The queue has been healthy since then, at about 120 completed per hour.
- **The errors fall into three groups, and the fix differs for each:**
  - **36 × `ETIMEDOUT ledger-proxy.internal:8443`**: a short outage. You can safely retry these now, but first check that the handler is safe to run twice, in case some of them reached the ledger.
  - **5 × `HTTP 400 invalid signature`**: retrying won't help. Check whether your webhook secret was rotated around 15:44.
  - **4 × `TypeError: Cannot read properties of null (reading 'amount')`**: a code bug with null payloads. Fix the handler before replaying these.
- **Also:** set up a dead-letter queue and a retry delay with backoff on this queue. Right now `retry_delay` is 0, so all three attempts happened within seconds during the outage.

## Fix this week

**3. 240 `app/sms-notify` jobs from a Dec 4 outage were never resent.**
- **Evidence:** They all failed with `HTTP 503 from api.sms-gateway.example` between 17:54 and 18:34 on Dec 4. Only one job created in that window ever completed.
- **What to do:** Decide whether those SMS messages still matter. If they do, replay them soon, because jobs are only kept for 14 days and these will be deleted around Dec 18. If they don't, cancel or ignore them.

**4. One `app/video-transcode` job has been stuck for two hours.**
- **Evidence:** Job `2d4225a4-1140-4ef5-81d2-f534f0f1edec` last sent a heartbeat at 15:54. The queue expects one every 60 seconds, and the other six active jobs on this queue sent one within the last minute. The worker was probably killed, but pg-boss hasn't marked the job as failed, so it will hold its slot until the 8-hour timeout at about 21:54.
- **What to do:** Fail or cancel it by hand so it can be retried.

**5. pg-boss's housekeeping may not be running.** This would also explain problem 4.
- **Evidence:**
  - In `pgboss.queue`, the `monitor_on` and `maintain_on` columns are empty for every queue.
  - All the count columns are 0 even though 11 jobs are active right now.
  - `pgboss.queue_stats` is empty.
  - The stuck job above wasn't cleaned up.
- **What to do:** Make sure at least one running process starts pg-boss with its supervise/maintenance option turned on.
- **Caveat:** This is my inference from these signals. If you run that housekeeping some other way, ignore this item.

**6. `app/search-index` jobs are timing out because the 300-second limit is too tight.**
- **Evidence:** 18 of the 30 failures are `job expired`. Jobs that succeed take 161 seconds at the median, 242 s at the 95th percentile, and up to 258 s. The failed ones ran 287–300 s before being cut off. The other 12 failures were `ECONNRESET opensearch.internal`.
- **What to do:** Raise `expireInSeconds` to about 600 seconds, or add heartbeats.

## Low priority / probably fine

- **`app/avatar-resize`:** 22 failures, all from bad input (HEIC files, files over 50 MB, corrupt JPEGs), and none were retried. That looks deliberate. It could be worth adding HEIC support.
- **`app/catalog-backfill`:** 600 jobs were cancelled before they started on Dec 8. Ignore this if you meant to cancel the backfill.
- **`app/export-v1`:** this queue has never had a job. You can probably delete it.
- **`app/ml-training`:** the 4 running jobs are healthy, and their heartbeats are current.

## Order to work in

1. Get inventory-sync running again and fix the duplicate scheduling.
2. Deal with the 45 payment failures: replay the timeouts, and fix the null bug and the signature issue.
3. Make sure pg-boss's housekeeping is running.
4. Then the rest.
