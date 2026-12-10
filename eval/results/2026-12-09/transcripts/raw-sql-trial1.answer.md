Your queue has two urgent problems. Three jobs are stuck, and a misconfigured retry policy used up your daily API quota. Smaller issues: every album-sync run fails, and the nightly report has missed two nights.

I looked at it read-only through `pgboss.*` at 05:45 UTC on Dec 10, using pg-boss schema version 37. Email is healthy: 3 jobs an hour for the last 20 hours, all completed.

## 🔴 Urgent

**1. Three `image-resize` jobs are stuck, and nothing is clearing them**
- They started between 01:25 and 01:45 UTC. Their last heartbeats were between 02:25 and 02:45, about 3 hours ago. They're set to heartbeat every 60 seconds and to time out after 900 seconds, so pg-boss should have failed and retried them hours ago.
- pg-boss's background maintenance doesn't seem to be running. Every queue has a blank last-maintenance time (`monitor_on` / `maintain_on`), and the job counts stored on each queue are all 0 even though there are active and failed jobs. `subscription` is empty, and mine was the only open database connection. (The data looks freshly loaded, so it's possible your workers just weren't connected when I checked.)
- **Fix:** make sure at least one running pg-boss instance has maintenance turned on (`supervise`, which is on by default) and check its startup logs for errors. Once maintenance runs, these jobs should time out and retry (`retry_count` is 0 and the limit is 2). If you need the images sooner, cancel and resend the three jobs: `26b1e9d6…`, `b0ea9436…`, `aeed58fb…`.

**2. `corpus-fill` burned through your quota: 140 failures in about 3 minutes (03:45–03:48)**
- 128 failed with `HTTP 429 … daily quota exceeded` from api.example.com. The queue retries immediately (`retry_delay=0`, no backoff), so each job made 3 rapid calls against a quota that won't reset until tomorrow.
- 12 failed with `TypeError: Cannot read properties of undefined (reading "tracks")`. That's a bug in your code, so retrying can't fix it. Every failed job I looked at had `data = null`, so check what the producer is sending.
- There's no dead-letter queue, so this work is gone unless you resend it.
- **Fix:** set a `retryDelay` with `retryBackoff: true`. Better, when you get a quota-exceeded 429, push the job back until the quota resets instead of retrying. Limit how fast jobs run, add a `deadLetter` queue, and fix the `tracks` handling. Resend the jobs after the quota resets.

## 🟠 High

**3. Every `album-sync` run fails with "job expired"**
- All 9 jobs since 23:45 used up their 3 attempts, each ending at about 59–60 seconds. This queue alone has `expire_seconds=60`; every other queue has 900. The work probably just takes longer than 60 seconds.
- Also, no album-sync jobs have been created since 02:25. They had been coming every 20 minutes, so whatever creates them seems to have stopped.
- **Fix:** raise `expireInSeconds`, or use heartbeats, and find out why it stopped creating jobs.

**4. `nightly-report` has missed two nights**
- It's scheduled for `0 3 * * *` America/New_York, which is 08:00 UTC. The last run was Dec 7, so the Dec 8 and Dec 9 runs never happened. This is probably the same cause as #1: scheduled jobs only get created while an instance with scheduling turned on is running.
- **Fix:** after #1 is fixed, check `getSchedules()` and run the two missed reports by hand.

## 🟡 Low

**5. `cleanup` runs twice every hour.** There are 2 identical jobs per hour with no singleton key. That suggests two instances are each creating the scheduled job, or something else is also sending it. Make the handler safe to run twice, or add a `singletonKey`.

**6. Old `webhooks` outage on Dec 5:** 40 jobs failed over 40 minutes with `ECONNREFUSED 10.0.0.5:443`. Webhooks are working again (the last 3 completed), but those 40 were never delivered and there's no dead-letter queue. If they still matter, replay them with `boss.retry()` and add a `deadLetter` queue.

**7. `legacy-export`** was created Oct 26 and has no jobs. It's probably a leftover you can delete.

I'd fix #1 first, since it probably explains #4 and maybe the album-sync jobs that stopped being created.
