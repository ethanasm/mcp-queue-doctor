# mcp-queue-doctor

An [MCP](https://modelcontextprotocol.io) server that **diagnoses** pg-boss job
queues — retry storms, stuck jobs, missed schedules, expiry overruns — and
reports what is broken, why, and the safest way to recover.

> **Status: early.** The scaffold, the read-only database layer, and the
> schema probe are in place and tested. The diagnosis tools described below are
> not implemented yet. See [Roadmap](#roadmap).

## Diagnosis, not introspection

Plenty of tools will show you the contents of your job table. That is rarely the
question you have at 7am.

```
❌ "3 jobs in enrichment/corpus-fill are in state 'failed'."

✅ "enrichment/corpus-fill failed 875 times in 40 minutes, 871 of them with
   HTTP 429 from setlist.fm. This is a retry storm against a rate-limited
   upstream, not 875 separate bugs. Recovery, safest first:
     1. Stop enqueuing to this queue until the quota window resets at 00:00 UTC.
     2. Add a cooldown gate in the client after consecutive 429s.
     3. Do NOT bulk-retry — the upstream is still limited and you will
        re-burn the retry budget.
   Evidence: [failure counts by minute, sampled error messages, retry config]"
```

The second answer is the product. Every finding carries the evidence it was
drawn from, so you — or an agent — can check the reasoning instead of trusting
it.

## Where the heuristics come from

The diagnosis rules are extracted from a morning health check that has run daily
in production since April 2026, against a pg-boss instance driving ~30 cron
queues. Every threshold in it was tuned by a real false positive or a real
missed failure, and each planned rule below is paired with the incident that
motivated it. That provenance is the point: these are not heuristics invented
for a README.

## Design principles

**Read-only.** Every query runs inside a `BEGIN READ ONLY` transaction with a
`statement_timeout` and a row cap. Recovery actions are *recommended*, with exact
commands — never executed. A confused agent cannot purge your queue, because the
database itself will refuse the write. Write tools may arrive later, off by
default, behind an explicit flag.

**Evidence, always.** A finding is
`{ severity, finding, evidence, explanation, recovery[] }`. `evidence` is the
actual rows or aggregates the rule fired on; `recovery` is ordered safest-first.

**Capability probing over version guessing.** The server establishes what your
schema actually offers before answering anything. This is paid for in
production: an upgrade removed `pgboss.archive` in v10, and the health check
this tool is extracted from spent weeks emitting a plausible-looking "missed
schedules" warning that was really SQLSTATE 42P01. A wrong diagnosis is worse
than no diagnosis.

**An adapter boundary, honestly scoped.** Rules are written against a queue
model, not against pg-boss SQL. pg-boss is the only adapter that ships. BullMQ
and Celery are deferred, not promised — the boundary exists so that a second
adapter stays *possible*, not to imply one is coming.

## Requirements

- Node.js ≥ 20.11
- pg-boss **v10 or newer** (the single-table schema). Earlier versions kept
  finished jobs in a separate `pgboss.archive` table; diagnosing those would
  silently miss every already-archived job, so the server refuses and tells you
  why rather than guessing.

## Install

```bash
npm install -g mcp-queue-doctor
```

## Configure

The only required setting is a connection string. Point it at a role with
`SELECT` on the pg-boss schema and nothing more — the read-only transaction is a
guarantee this code makes, but a least-privilege role is a guarantee that does
not depend on this code being correct.

| Variable | Default | Purpose |
|:---|:---|:---|
| `QUEUE_DOCTOR_DATABASE_URL` / `DATABASE_URL` | — | **Required.** Postgres connection string |
| `QUEUE_DOCTOR_SCHEMA` | `pgboss` | Schema pg-boss was installed into |
| `QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS` | `5000` | Per-query timeout (100–120000) |
| `QUEUE_DOCTOR_MAX_ROWS` | `500` | Row cap per query (1–10000) |
| `QUEUE_DOCTOR_LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` |

See [`.env.example`](.env.example).

### Claude Desktop / Claude Code

```json
{
  "mcpServers": {
    "queue-doctor": {
      "command": "mcp-queue-doctor",
      "env": {
        "QUEUE_DOCTOR_DATABASE_URL": "postgres://readonly:pw@localhost:5432/app"
      }
    }
  }
}
```

Then ask: *"Is anything wrong with my job queue?"*

## Tools

Available now:

| Tool | Answers |
|:---|:---|
| `server_info` | Is the database reachable, which schema was found, and is it supported? Call this first whenever another tool returns something unexpected. |

Planned — see [Roadmap](#roadmap):

| Tool | Answers |
|:---|:---|
| `queue_overview` | Per-queue counts by state, stuck-active count, retry depth, worst offender |
| `failed_jobs` | Failures in a window, grouped by queue, with sampled errors |
| `stuck_jobs` | `active` rows older than a threshold, with age and expiry context |
| `missed_schedules` | Cron queues whose latest firing falls outside its expected window |
| `job_detail` | One job's lifecycle: transitions, retry history, error payload |
| `schedule_status` | Registered schedules with cron, timezone, last and next expected firing |
| `diagnose` | Runs the whole rule catalog and returns ranked findings |

`missed_schedules` derives its expectations from pg-boss's own `schedule` table
by parsing each cron expression, so the common case needs no configuration.

## Roadmap

- [x] **Phase 0** — scaffold, read-only database layer, schema probe, CI
- [ ] **Phase 1** — the read-only tool surface above
- [ ] **Phase 2** — the diagnosis engine: retry storms, expiry overruns, stuck
      workers, missed schedules, retention-window confusion, duplicate worker
      registration, dead queues
- [ ] **Phase 3** — a `docker compose up` demo with a chaos worker that
      manufactures each pathology on demand
- [ ] **Phase 4** *(maybe)* — opt-in write tools; log-provider correlation

## What this is not

- **Not a queue browser.** If you want to page through jobs, `psql` is better.
- **Not a dashboard.** This is agent infrastructure; your MCP client is the UI.
- **Not multi-backend.** One adapter, done properly, beats three done shallowly.
- **Not a writer.** It will not retry, cancel, or purge anything.

## Development

```bash
npm install
npm run verify     # lint + typecheck + test + build
```

The test suite drives the database layer through a scripted fake client, so it
runs with no Postgres, no containers, and no network.

## License

MIT
