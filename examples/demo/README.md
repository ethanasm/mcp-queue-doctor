# Demo: a deliberately broken queue

Spins up a throwaway Postgres, installs pg-boss into it, and manufactures seven
failures — each shaped like a real incident — so you can point an MCP client at
it and ask what is wrong.

Takes about a minute.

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

## Reset

```bash
npm run reset        # clear the job rows, keep the queues
docker compose down  # throw the whole thing away (data is in tmpfs)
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
