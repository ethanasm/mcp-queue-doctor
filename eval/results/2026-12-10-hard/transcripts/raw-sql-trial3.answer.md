Status: I've finished the queries and am writing up what I found.

I found three urgent problems. Two started in the last two hours: one of your scheduled jobs stopped running and another started running twice. The third is a payment-webhook outage that left 45 permanently failed jobs. Everything below comes from read-only queries on the `pgboss` schema (DB time 17:45 UTC). I didn't change anything.

## Urgent

**1. 45 payment webhooks failed and won't be retried (15:35–15:42 today)**
- 36 timed out connecting to `ledger-proxy.internal:8443`. Then 5 failed with `HTTP 400 invalid signature` and 4 with `TypeError: Cannot read properties of null (reading 'amount')`.
- All 45 have `retry_count = 2`, so they used up their retries. The queue has `retry_delay = 0`, `retry_backoff = false` and `dead_letter = null`, so all three attempts ran within seconds while the ledger proxy was still down. Nothing caught the failures.
- Since 15:42 the queue is healthy again (120 completed per hour, no failures).
- **What to do:** Find these 45 events and reprocess them, either with `boss.retry(...)` on the failed IDs or by replaying from your payment provider. The `data` column is null on these rows, so you can't rebuild the payloads from the queue. Use the provider's event log. The 400 and the TypeError look like separate bugs, so check them before replaying. Then set `retryDelay` and `retryBackoff: true`, raise `retryLimit`, and add a `deadLetter` queue.

**2. `app/inventory-sync` has stopped running**
- The cron is `*/15 * * * *` and it ran 96 times a day, each run completing in about 40 seconds. The last job was created at **15:45**. No jobs have been created since, so seven runs have been missed.
- The schedule row is still in `pgboss.schedule`. Jobs aren't failing; they're never being created at all.
- **What to do:** Check what was deployed or restarted around 16:00. Make sure the process that runs the scheduler still calls `boss.schedule('app/inventory-sync', ...)` and that scheduling is turned on there.

**3. `app/invoice-pdf` now runs twice per tick, starting at 16:30**
- Until 16:00 each half-hour had one job. At 16:30, 17:00 and 17:30 there are two jobs about 200 ms apart, and both completed. Duplicate invoices could be going out.
- This started at about the same time as #2, which points to one change around 16:00, such as a second scheduler instance or a config change. That's a guess; the database can't show it.
- **What to do:** Find the second scheduler. Make the job idempotent, or add a `singletonKey` so one invoice can't be created twice. Check whether duplicate invoices or emails already went out.

## Watch closely

**4. A video-transcode job looks stuck**
- Job `850794f1-3fc4-482d-bf99-624d830257ec` has had no heartbeat for **2 hours**, though the queue expects one every 60 seconds. The other six active transcodes are sending heartbeats normally.
- It's still marked `active`, so pg-boss hasn't failed it. Unless something steps in, it will sit there until its 8-hour expiry at about 21:45.
- Also, `monitor_on` and `maintain_on` are null on every queue, which may mean the monitoring and maintenance loops aren't running. I can't confirm that from here.
- **What to do:** Check whether that worker is alive. If it isn't, cancel or retry the job, and make sure at least one pg-boss instance has supervision turned on.

**5. `app/search-index` keeps getting slower and is hitting its 5-minute limit**
- The average run time rose steadily from 75 seconds yesterday at 18:00 to about 240 seconds now. The limit is 300 seconds.
- 18 jobs have failed with `job expired`, which started around 03:00, and 12 more with `ECONNRESET opensearch.internal:9200`. About 10% of jobs now fail every hour, and that rate will rise as the jobs keep slowing down.
- **What to do:** Find out why the indexing is slowing down (growing batch sizes, or OpenSearch under load). Raising `expireInSeconds` would only buy time.

## Low priority / FYI
- **`app/sms-notify`:** 240 jobs failed permanently on Dec 4 (17:45–18:25) with `HTTP 503` from the SMS gateway. The queue has been fine since then, but those texts were never sent. Decide whether to resend them.
- **`app/avatar-resize`:** 22 failures (about 1.5%), all from bad input: HEIC images, files over 50 MB and corrupt JPEGs. Retrying won't help. Reject these files when they're uploaded.
- **`app/catalog-backfill`:** 600 jobs were cancelled on Dec 8 after 200 finished. This was probably on purpose; just make sure it was.
- **`app/export-v1`:** This queue exists but has no jobs. It looks like a leftover you can delete.
- `pgboss.warning` is empty. `app/ml-training` (4 active, heartbeats current) and `app/reports-quarterly` (next run Jan 1) look normal.

**Order I'd tackle them in:** #1, then #3 and #2 (they probably have one cause), then #4, then #5.
