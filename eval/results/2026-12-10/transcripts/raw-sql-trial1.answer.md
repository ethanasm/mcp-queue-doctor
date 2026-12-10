# What's wrong with your job queue

The biggest problem is that pg-boss's own background work (maintenance and cron) doesn't seem to be running. That would explain the jobs stuck for 4 hours and the nightly report that hasn't run in 3 days. One queue fails every time because of its settings, and one burned through its retries in about 3 minutes against an API that was rate-limiting it. Email and webhooks are working right now.

## 🔴 Urgent

**1. Maintenance and cron appear to be stopped.**
- **Stuck jobs:** 3 `demo/image-resize` jobs have been "active" for 4h00m–4h20m. Their last heartbeats were 3h00m–3h20m ago, but the queue's heartbeat limit is 60s and its expiry limit is 900s. If maintenance were running, pg-boss would have failed and retried them hours ago. The workers holding them probably crashed.
- **Missed nightly reports:** `demo/nightly-report` is scheduled for `0 3 * * *` (America/New_York), but its last run was 2026-12-07. It missed Dec 8, 9 and 10.
- **Status fields are empty:** `pgboss.version.cron_on` and every queue's `monitor_on` / `maintain_on` are null. Every queue's stored counts are 0, even though there are 3 active and 189 failed jobs. That means those counts aren't being refreshed.
- **Fix:** make sure at least one running pg-boss instance has `supervise` and `schedule` turned on (they're on by default, so check whether something turns them off, e.g. on worker-only instances). Check that instance's logs for errors from the maintenance loop. Once maintenance runs, the 3 stuck jobs should fail on their own and get retried (each has 2 retries left). Then check whether the image-resize workers are actually running.

**2. `demo/album-sync` fails every time.**
- All 9 jobs (one every 20 min, 11:35–14:15) failed with `job expired` after their final retry. Each attempt ran 58–60s, and the queue's `expire_seconds` is **60**. Every other queue uses 900.
- The job needs more than a minute, so pg-boss stops it at 60s every time. Retrying can't help.
- **Fix:** raise `expireInSeconds` on the queue, or use heartbeats for long runs. Also note that no album-sync jobs have been created since 14:15. Check whether whatever creates them has stopped too.

## 🟠 Should fix soon

**3. `demo/corpus-fill` used up its retries in about 3 minutes.**
- 140 jobs failed between 15:35 and 15:38. 128 failed with `HTTP 429 Too Many Requests … (daily quota exceeded)`.
- The queue has `retry_delay = 0` and no backoff, so all 3 attempts hit an API that was already over its limit. Retrying immediately can't recover from a daily quota.
- The last 12 failed with `TypeError: Cannot read properties of undefined (reading "tracks")`. My guess is your handler reads a response without checking whether it's an error, probably the 429 response. That's a code bug either way.
- **Fix:** add `retryDelay` and `retryBackoff` (or have the handler wait until the quota resets on a 429), limit how many jobs you send at once, and guard the `.tracks` access. After the quota resets, re-send the 140 jobs. Their payloads are null, so you'll need to rebuild the inputs from wherever they came from.

**4. `demo/cleanup` runs twice an hour.**
- Every hour from 13:00 to 17:00 has two identical jobs created at exactly `:00:00`. None has a singleton key.
- I couldn't confirm the cause from the data. Since pg-boss's cron looks stopped (item 1), my guess is that something outside pg-boss sends this job, such as `node-cron` or `setInterval`, and two instances are each doing it. pg-boss's own cron would normally prevent duplicates.
- **Fix:** have exactly one scheduler send it (preferably `boss.schedule`), or add `singletonKey` / `singletonSeconds`. If cleanup isn't safe to run twice at once, this matters more.

## 🟢 Low / FYI

**5. `demo/webhooks` had an outage on Dec 5 that's now over.** 40 jobs failed between 17:35 and 18:14 with `ECONNREFUSED 10.0.0.5:443`. Recent jobs succeed on the first try. Those 40 webhooks were never delivered, and the queue has no dead letter queue, so decide whether to replay them. Consider adding a dead letter queue and a retry delay so a short outage doesn't use up all the retries.

**6. `demo/legacy-export` is an empty queue** (created 2026-10-26, no jobs). If nothing uses it anymore, delete it.

`demo/email` is healthy: 60 jobs, all completed on the first try, the latest at 17:35.

**Order to work in:** first get maintenance and cron running again (item 1), which also frees up image-resize and the nightly report. Then raise album-sync's expiry, then add retry delays to corpus-fill and fix the `.tracks` bug.
