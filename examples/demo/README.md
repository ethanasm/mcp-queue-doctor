# Demo: a deliberately broken queue

Spins up a throwaway Postgres, installs pg-boss into it, and manufactures seven
failures — each shaped like a real incident — so you can point an MCP client at
it and ask what is wrong.

Takes about a minute. There is a **second backend** below whose whole purpose is
the contrast: the same rules against graphile-worker, where four of them go
quiet on purpose.

## Run it

```bash
cd examples/demo
docker compose up -d
npm install
npm run chaos
```

That prints what it planted. Then point your MCP client at the same database:

```json
{
  "mcpServers": {
    "queue-doctor": {
      "command": "npx",
      "args": ["-y", "mcp-queue-doctor"],
      "env": {
        "QUEUE_DOCTOR_DATABASE_URL": "postgres://demo:demo@127.0.0.1:55432/demo"
      }
    }
  }
}
```

And ask:

> **What's wrong with my job queue?**

## What gets planted

| Queue | Scenario | Rule it should trip |
|:---|:---|:---|
| `demo/corpus-fill` | 140 failures in ~3 minutes, 91% of them HTTP 429 | `retry-storm` (critical) |
| `demo/image-resize` | 3 jobs active 4h with heartbeats that stopped 3h ago | `stuck-jobs` (critical) |
| `demo/album-sync` | 9 failures whose durations all sit at the 60s expiry | `expiry-overrun` |
| `demo/nightly-report` | Daily 03:00 cron whose last run was 3 days ago | `missed-schedule` |
| `demo/cleanup` | Hourly cron enqueued twice per tick, 5 ticks running | `duplicate-registration` |
| `demo/webhooks` | 40 failures from 5 days ago, working fine since | `retention-window` (info) |
| `demo/legacy-export` | Registered 45 days ago, has never held a job | `dead-queue` (info) |
| `demo/email` | Ordinary successful traffic | nothing — the control |

`demo/email` is there on purpose. A diagnostic that flags everything is as
useless as one that flags nothing, so the demo includes a queue that is simply
fine.

## A storm that is over

None of the seven scenarios above is fixed by writing to the queue: each needs a
person to change code, config or infrastructure. To see the
[triage agent](../../agent) take the approve-and-execute path, seed one more:

```bash
npm run chaos:recovered
```

| Queue | Scenario | Rule it should trip |
|:---|:---|:---|
| `demo/thumbnails` | 60 failures with HTTP 503 in two minutes, three hours ago, then 40 successes since | `retry-storm` (warning) |

It is the same rule as `demo/corpus-fill`, with the opposite answer: the 429
storm's daily quota is still exhausted, so retrying feeds it, while the 503s
came from a deploy that ended hours ago and the queue has completed work
since. Retrying the stranded jobs is now the fix, ideally a small sample first.
A plain `npm run chaos` removes the queue again, so the default demo stays at
seven.

## The same rules against a different backend

graphile-worker installs into the same throwaway database, under its own
schema, so both backends coexist and you can compare answers directly:

```bash
npm run chaos:graphile
```

Point a second MCP server at it — same database URL, different backend:

```json
{
  "mcpServers": {
    "queue-doctor-graphile": {
      "command": "npx",
      "args": ["-y", "mcp-queue-doctor"],
      "env": {
        "QUEUE_DOCTOR_DATABASE_URL": "postgres://demo:demo@127.0.0.1:55432/demo",
        "QUEUE_DOCTOR_BACKEND": "graphile"
      }
    }
  }
}
```

| Queue | Scenario | Rule it should trip |
|:---|:---|:---|
| `demo/corpus-fill` | 60 failures, 100% HTTP 429 | `retry-storm` |
| `demo/image-resize` | 3 jobs locked 5h ago | `stuck-jobs` |
| `demo/email` | ordinary queued work | nothing — the control |

**Two rules, not seven — and that is the point.** graphile-worker deletes a job
when it succeeds, has no per-job expiry, no worker heartbeats, and keeps its
cron expressions in a config file rather than the database. So
`expiry-overrun`, `missed-schedule`, `duplicate-registration` and
`retention-window` have nothing to work with.

They stay **silent** rather than reporting zero. "0 missed schedules" reads like
an all-clear when the truth is "this backend cannot tell you" — so instead each
backend declares what it can answer, and `server_info` reports it:

```
capabilities: retainsFinishedJobs=false jobExpiry=false heartbeats=false
              schedules=false queueConfig=false firingHistory=false

limitations:
  - graphile-worker deletes a job when it succeeds, so completion counts and
    the retention-window check do not apply …
  - There are no worker heartbeats, so a stuck job can only be judged by how
    long it has been locked.
  …
```

Notice the difference inside a rule that *does* fire on both: on pg-boss the
stuck-job finding says the worker stopped checking in three hours ago; here it
can only say the job has been locked for five, because there is no heartbeat to
read. Same rule, honestly narrower answer.

## Reset

```bash
npm run reset           # clear the pg-boss job rows, keep the queues
npm run reset:graphile  # drop the graphile schema (leaves pg-boss alone)
docker compose down     # throw the whole thing away (data is in tmpfs)
```

## Notes

- The chaos script **writes fixture data**, including direct inserts into
  `pgboss.job`. Point it only at a disposable database. It defaults to the
  demo's own Postgres and will not touch anything else unless you set
  `DEMO_DATABASE_URL`.
- Job rows are inserted directly rather than produced by real workers, because
  you cannot ask pg-boss to have failed something three days ago. The rows are
  otherwise ordinary — mcp-queue-doctor reads them through exactly the same
  queries it would use against your production database.
- Override the host port with `DEMO_PG_PORT` if 55432 is taken.
- `chaos-graphile.mjs` drops and recreates its schema on every run, so
  re-running never stacks fixtures on the previous run's. It only ever touches
  the `graphile_worker` schema — the pg-boss demo in the same database is left
  alone.
