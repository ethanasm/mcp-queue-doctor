I have enough evidence and am writing up the findings now.

# Job queue health check (pg-boss v37)

The database clock reads **2026-12-10 05:46 UTC**. All times below are UTC. I only ran read-only queries.

## Fix now

**1. pg-boss maintenance doesn't appear to be running, so 3 jobs are stuck.**
- Three `demo/image-resize` jobs are marked `active`. They started 4–4.3 hours ago. They're set to send a heartbeat every 60s and expire after 900s (15 min), but their last heartbeats were between 02:26 and 02:46, more than 3 hours ago. Whatever was running them died, and pg-boss never noticed.
- In `pgboss.queue`, `maintain_on` and `monitor_on` are empty for every queue, and all the stored counts are 0 even though jobs exist. In `pgboss.version`, `cron_on` is also empty. Together this looks like the background maintenance and monitoring isn't running at all.
- Because of that, these jobs will never time out on their own. They'll sit as `active` and never be retried.
- **What to do:** check that at least one pg-boss process starts with maintenance (supervise) and scheduling turned on, isn't failing at startup, and has write access to the `pgboss` schema. Once that runs, the 3 jobs should expire and be retried (retry_limit 2). You can also cancel or retry them by hand.

**2. `demo/nightly-report` hasn't run in 3 days.**
- It's scheduled for `0 3 * * *` America/New_York, which is 08:00 UTC. The only job ever recorded ran on 2026-12-07, so it missed 12-08 and 12-09.
- This could be the same scheduler problem as #1. It's odd that `demo/cleanup` still runs, though, so also check whether something in your app creates cleanup jobs directly.

**3. `demo/album-sync` fails every single time.**
- All 9 runs (one every 20 min from 23:46 to 02:26) failed with `job expired` after 58–60s, using up both retries.
- This queue's expiry is **60 seconds**, while every other queue has 900. The work clearly takes longer than 60s, so pg-boss kills it every time.
- **What to do:** raise `expire_seconds` (or `expireInSeconds` in your code), or turn on heartbeats for this queue.

## Fix soon

**4. `demo/corpus-fill` spent its whole API quota in under 3 minutes.**
- 140 jobs were created between 03:46 and 03:49. 128 failed with `HTTP 429 … daily quota exceeded` from api.example.com. The last 12 failed with `TypeError: Cannot read properties of undefined (reading "tracks")`.
- The TypeError is probably your handler reading a response that doesn't contain the expected data, for example an error response from the API. That's a guess.
- The queue retries immediately (`retry_delay 0`, no backoff), so each retry also hit the limit. None of these jobs will be retried again.
- **What to do:**
  - Limit how many of these jobs run at once.
  - Add a retry delay with backoff.
  - Check the response before reading `.tracks`.
  - Re-queue the 140 failed jobs once the quota resets.

**5. `demo/cleanup` runs twice every hour.**
- Each hour from 00:46 to 04:46 has two identical jobs with the same creation time, and neither has a singleton key.
- This suggests two instances are each creating the job. Make the cleanup safe to run twice, or set a `singletonKey` so only one job is created per hour.

## Fine or low priority

- **`demo/webhooks`:** 40 jobs failed with `ECONNREFUSED 10.0.0.5:443` on 12-05. The last 3 runs (03:46–05:46 today) succeeded, so it looks recovered. No queue has a dead-letter queue set, so those 40 webhooks were never delivered. Replay them if they matter, and consider adding a dead-letter queue.
- **`demo/email`:** healthy. It steadily runs 3 jobs an hour, each starting within about 1s.
- **`demo/legacy-export`:** the queue was created in October and has no jobs. It's probably left over and could be deleted.
- `pgboss.warning` is empty, but that's expected if maintenance and monitoring aren't running.

**Where to start:** fix #1 first, since it should unstick the image-resize jobs and may bring back the nightly report. Then fix the 60s expiry on album-sync (#3).
