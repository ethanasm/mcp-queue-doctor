I found four problems that need action now and a few smaller ones. For context, the database clock reads 2026-12-10 05:49 UTC.

## Act now

**1. Three `demo/image-resize` jobs are stuck, and pg-boss isn't cleaning them up**
- All three are still marked `active`. They started between 01:28 and 01:48 UTC, about 4 hours ago. Each job is supposed to send a heartbeat every 60 seconds, but the last ones arrived between 02:28 and 02:48, about 3 hours ago. The queue's timeout is 900s (15 minutes).
- So the workers handling them almost certainly crashed or hung. These jobs should have been expired and retried long ago (they have 0 of 2 retries used).
- The fact that they weren't suggests pg-boss's maintenance isn't running. `maintain_on` and `monitor_on` are null for every queue, and the cached counts in `pgboss.queue` (`queued_count`, `active_count` and so on) are all 0, which doesn't match the actual jobs.
- **What to do:** make sure at least one running pg-boss instance has maintenance turned on (check `supervise` and related options are not disabled) and that it is actually up. After that, these jobs should expire and retry on their own. Also look at the image-resize worker logs around 02:30–02:50 UTC.

**2. `demo/corpus-fill`: every job failed, mostly because it used up the API's daily quota**
- 140 jobs failed between 03:48 and 03:51 UTC. 128 got `HTTP 429 … daily quota exceeded` from api.example.com. The other 12 hit `TypeError: Cannot read properties of undefined (reading "tracks")` right after.
- The queue retries immediately with no delay (`retry_delay=0`, `retry_backoff=false`, `retry_limit=2`). Each failed job could have tried up to 3 times within seconds, which made the quota problem worse.
- The TypeError is very likely the same incident: the code reads `.tracks` without checking whether the request succeeded.
- **What to do:**
  - Limit how fast these jobs run.
  - Add `retryDelay` plus `retryBackoff`, or put off the work until the quota resets.
  - Check the response status before reading `.tracks`.
  - Re-run the 140 failed jobs once the quota resets.

**3. `demo/album-sync`: every run fails because the time limit is too short**
- All 9 jobs (one every 20 minutes from 23:48 to 02:28) failed with `job expired`, each after 58–60 seconds.
- This queue's `expire_seconds` is **60**; the other queues use 900. The work simply needs more than a minute.
- Also, no album-sync jobs have been created since 02:28, so whatever creates them may have stopped too.
- **What to do:** raise `expireInSeconds` for this queue, or use heartbeats like image-resize. Then check why new jobs stopped being created.

**4. `demo/nightly-report` hasn't run for 2 nights**
- It's scheduled for `0 3 * * *` America/New_York (08:00 UTC). The only job in the table is from Dec 7, and no job was created on Dec 8 or Dec 9.
- `version.cron_on` is also null. **What to do:** check that the scheduler is running on an instance that has scheduling turned on, and make sure this schedule hasn't been removed.

## Lower priority

- **`demo/cleanup` creates two jobs every hour.** Each hourly run has two identical jobs created at the same moment. That usually means two schedulers are running, or the schedule was registered twice. It's harmless if the job is safe to run twice, but find out why.
- **`demo/webhooks` has 40 old failures.** They happened on Dec 5 between 05:48 and 06:27 with `ECONNREFUSED 10.0.0.5:443`. Recent jobs succeed, so that outage is over, but those 40 webhooks were never delivered. Decide whether to send them again.
- **None of your queues has a dead-letter queue.** Failed jobs just sit in the table until they're cleaned up. Consider setting `deadLetter` on important queues, especially webhooks and corpus-fill.
- **`demo/legacy-export` is unused.** It was created in October and has no jobs. Delete it if it's no longer needed.
- **`demo/email` looks fine:** 60 completed, no failures.

## Suggested order
1. Get maintenance and scheduling running (fixes problems 1 and 4, and probably the duplicate cleanup jobs).
2. Raise the album-sync time limit.
3. Fix corpus-fill's retry timing and its `.tracks` check before the quota resets, then re-run the failed jobs.
4. Re-send the webhooks if you need them.
