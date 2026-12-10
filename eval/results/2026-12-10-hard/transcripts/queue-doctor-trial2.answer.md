I found four real problems, but none is an outage. The tool rated the video-transcode queue as the critical one, and that's overstated: only one of its six long-running jobs is actually dead. Here they are, most urgent first.

## 1. `app/invoice-pdf` creates every run twice. Still happening. **High**
The last three 30-minute ticks (16:30, 17:00, 17:30 UTC) each created 2 jobs instead of 1. That usually means the schedule or worker is registered twice in one process, often from hot reload or a startup entry point that runs twice. It began at 16:30, so check whatever deployed or restarted around then.
- **Why it matters:** if the handler isn't idempotent, customers may be getting duplicate invoices or emails. Check that first.
- **Fix:** make registration run only once per process (guard it), then confirm that later ticks create one job each.

## 2. `app/search-index` jobs are being killed at their time limit. Still happening. **High**
18 of the last 30 failures ran 286–295s against the queue's 300s expiry. I opened one (`24221413…`, failed 17:28): its output is `"job expired"`, and it used all 2 of its retries. The handler isn't crashing; pg-boss is stopping it at the limit, so retrying won't help. Any index updates these jobs were meant to do aren't happening.
- **Fix:** give the handler its own time budget under 300s so it stops cleanly and saves progress. Have it work oldest-first so cut-short runs still get through the backlog. Or, if the work really needs longer, raise `expire_seconds` on the queue.

## 3. `app/payment-webhooks`: 45 webhooks failed for good. Burst is over, cleanup needed. **High for data, low for ongoing risk**
All 45 failures happened between 15:34 and 15:40 UTC, with nothing since. Every one used all its retries (2/2), and there's **no dead-letter queue**, so these payment events won't be processed unless someone replays them. There are three separate errors:
- **36× `ETIMEDOUT connecting to ledger-proxy.internal:8443`**: a network or upstream problem. Find out what happened to ledger-proxy around 15:34. Once it's healthy, these 36 jobs should be safe to retry.
- **5× `HTTP 400 invalid signature`** and **4× `TypeError: Cannot read properties of null (reading 'amount')`**: these are not network blips. A retry will fail the same way. The null `amount` is a handler bug, probably a payload with no amount. Look at the payloads before replaying any of these nine.
- Every failed job ran exactly 30s, so a 30s client timeout is probably in play.
- **Also:** add a dead-letter queue here so the next failed payment event isn't silently dropped.

## 4. `app/video-transcode`: one dead job. **Medium**
The tool flagged 6 "stuck" jobs as critical, but 5 of them sent a heartbeat within the last minute. Those are just slow transcodes. Only **`842298b8-f8ad-4ddc-b6f5-6dc14383b3db`** is abandoned: it started at 13:43, and its last heartbeat was about 2h ago (around 15:43). The worker holding it is gone, probably killed or out of memory. Another job in this queue started at 15:43, which hints at a worker restart, but I haven't confirmed that.
- If you do nothing, pg-boss will reclaim it at its 8h expiry (around 21:43 UTC) and retry it (0 of 2 retries used). That's about 4 more hours of delay.
- If it can't wait, first make sure no live worker holds it, then fail it by hand. Doing that while a worker still holds it would run it twice.
- If transcode workers often die mid-job, look at memory limits and graceful shutdown.

## Not problems
- **`app/ml-training`:** the tool's wording says it can't tell slow from dead, but all 4 long-running jobs have fresh heartbeats (11–47s) and are well inside their 12h expiry. They're just slow, so nothing to do.
- **`app/sms-notify`:** its 240 failed rows are all older than 24h. That's history kept for the 14-day retention period, not new breakage.
- **`app/export-v1`:** no jobs for at least 14 days. That's fine if it's an on-demand queue. If it should be getting work, check the code that adds jobs to it, not the worker.

No missed cron schedules were flagged. Everything I ran was read-only; I didn't change any queue.
