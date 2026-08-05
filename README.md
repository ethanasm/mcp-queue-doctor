# mcp-queue-doctor

An [MCP](https://modelcontextprotocol.io) server that **diagnoses** pg-boss job
queues — retry storms, stuck workers, missed schedules, expiry overruns — and
reports what is broken, why, and the safest way to recover.

```
❌ "3 jobs in enrichment/corpus-fill are in state 'failed'."

✅ "enrichment/corpus-fill failed 140 times over 3m, peaking at 50 failures in a
   single minute. 91% share one error, which looks like an upstream rate limit.
   This is one fault reproduced many times, not many separate faults — so the fix
   belongs at the source, and retrying the jobs individually will reproduce it.

   Recovery, safest first:
     1. Stop enqueuing to this queue — every new job feeds the same failure.
     2. Confirm when the upstream quota resets; treat that as the time to resume.
     3. Add a cooldown gate after N consecutive 429s.
     ⚠ Do NOT bulk-retry yet — the upstream is still limited.

   Evidence: 140 failures, 91% 'HTTP 429 Too Many Requests (daily quota
   exceeded)', peak 50/min, busiest minutes [...], 12 other errors [...]"
```

The second answer is the product. Every finding carries the evidence it was
drawn from, so you — or an agent — can check the reasoning instead of trusting
it.

## Where the heuristics come from

The rules are extracted from a morning health check that has run daily in
production since April 2026 against a pg-boss instance driving ~30 cron queues.
Every threshold was tuned by a real false positive or a real missed failure, and
each rule below names the incident that motivated it. That provenance is the
point: these are not heuristics invented for a README.

## Install

```bash
npm install -g mcp-queue-doctor
```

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

**Want to see it work first?** [`examples/demo`](examples/demo) spins up a
throwaway Postgres and manufactures seven failures in about a minute.

## Tools

| Tool | Answers |
|:---|:---|
| `diagnose` | **Start here.** Runs the whole rule catalog, returns ranked findings with evidence and recovery steps |
| `queue_overview` | Per-queue counts by state, stuck jobs, and each queue's expiry/retention/retry config |
| `failed_jobs` | Failures in a window with error messages, plus a per-queue error-frequency breakdown |
| `stuck_jobs` | Jobs active past a threshold, with age, expiry, and heartbeat staleness |
| `missed_schedules` | Cron queues whose latest firing is older than their expression implies |
| `schedule_status` | Every registered schedule with cron, timezone, last firing, and next expected |
| `job_detail` | One job's full record: state, timings, retries, payload, output |
| `server_info` | Connectivity, detected schema, matched dialect, and reduced capabilities |

Schedule expectations are derived from pg-boss's own `schedule` table by parsing
each cron expression, so **the common case needs no configuration**. The health
check this was extracted from carried a hand-maintained list of expected jobs
that silently stopped covering whatever nobody remembered to add.

## The rule catalog

| Rule | Fires when | Motivating incident |
|:---|:---|:---|
| `retry-storm` | Many failures, densely packed, dominated by one error | A daily API quota tipped over and 875 corpus-fill jobs failed in one night. The count suggested 875 problems; the shape showed one |
| `expiry-overrun` | Failure durations cluster at the queue's expiry | A full-corpus sweep couldn't finish inside a 30-minute expiry once upstream throttling slowed it. It reported as a job failure nightly; the fix was an internal wall-clock budget |
| `stuck-jobs` | Jobs active far too long, or heartbeats stopped | A worker killed without graceful shutdown leaves rows active until maintenance reclaims them |
| `missed-schedule` | Latest firing predates the last expected tick | Distinguishes "never fired" (scheduler never booted) from "stopped firing" |
| `duplicate-registration` | A cron queue enqueued twice for one tick | An instrumentation hook invoked job registration twice per process, so every cron ran double for weeks |
| `retention-window` | Failed-row count disagrees with the windowed count | A health email stayed yellow for days after the bug was fixed, counting rows that failed days earlier |
| `dead-queue` | Registered long ago, unscheduled, holds nothing | A producer that stopped, or a registration dropped in a refactor |

Failures are classified (`rate_limit`, `transient_transport`, `auth`,
`not_found`) because the class changes the advice: the right response to a storm
of 429s is close to the opposite of the right response to connection resets.

## Versioned against pg-boss

pg-boss's tables are not a stable API. Across versions it has renamed every
timestamp column (`createdon` → `created_on`), dropped a whole table (`archive`,
removed in v10), changed a duration from an interval to an integer (`expire_in`
→ `expire_seconds`), partitioned the job table, and added columns
(`heartbeat_on`) that materially change what can be diagnosed.

A tool that hard-codes one shape breaks on the next upgrade — silently, if it is
unlucky. That is exactly how the health check this is extracted from spent weeks
emitting a confident, wrong "missed schedules" warning that was really SQLSTATE
42P01 after `pgboss.archive` disappeared.

So schema knowledge lives in one file, [`src/pgboss/dialect.ts`](src/pgboss/dialect.ts), as data:

- **Every relation and column name is declared in a dialect.** Query builders
  emit identifiers from it, so supporting a new pg-boss layout is an edit to
  that file — no SQL elsewhere mentions a pg-boss table by name.
- **Dialects are matched on observed shape, not on a version number.** pg-boss's
  release→schema-version mapping is not published as a contract, and a guessed
  mapping would reintroduce the very failure this guards against. The version
  integer is read, reported, and used to say *"this is newer than anything we
  have verified"* — but it never decides which SQL runs.
- **Optional columns are feature-detected.** No `heartbeat_on`? Stuck-job
  detection degrades to age-based and says so, instead of failing.
- **Unknown layouts are refused, by name.** A pre-v10 schema is recognised
  specifically and rejected with the reason, because diagnosing it against
  modern queries would silently miss every archived job. A wrong diagnosis is
  worse than a refusal.

`server_info` reports the matched dialect, the schema version, whether that
version has been *verified* against real pg-boss, and any reduced capabilities.

Currently verified: **pg-boss 12.27.0 (schema version 37)**, checked by booting
it and reading `information_schema`. Supported floor: **pg-boss v10+**.

## Read-only, by construction

Every query runs inside a `BEGIN READ ONLY` transaction with a
`statement_timeout` and a row cap, and is always rolled back. Recovery actions
are *recommended*, with exact commands — never executed. A confused agent cannot
purge your queue, because the database itself refuses the write.

Three independent guarantees, because the failure being guarded against is
writing to someone's production queue:

1. `BEGIN READ ONLY` on every transaction
2. `default_transaction_read_only=on` at connection level
3. The docs tell you to connect as a least-privilege role — the only guarantee
   that does not depend on this code being correct

Timeouts bind as parameters via `set_config(..., is_local => true)` rather than
being interpolated into SQL. The schema name — the one identifier that cannot be
a bind parameter — is validated against an identifier grammar and quoted.

## Configuration

| Variable | Default | Purpose |
|:---|:---|:---|
| `QUEUE_DOCTOR_DATABASE_URL` / `DATABASE_URL` | — | **Required.** Postgres connection string |
| `QUEUE_DOCTOR_SCHEMA` | `pgboss` | Schema pg-boss was installed into |
| `QUEUE_DOCTOR_STATEMENT_TIMEOUT_MS` | `5000` | Per-query timeout (100–120000) |
| `QUEUE_DOCTOR_MAX_ROWS` | `500` | Row cap per query (1–10000) |
| `QUEUE_DOCTOR_LOG_LEVEL` | `info` | `debug`/`info`/`warn`/`error`/`silent` (stderr) |

See [`.env.example`](.env.example). Requires Node.js ≥ 20.11.

## What this is not

- **Not a queue browser.** To page through jobs, `psql` is better.
- **Not a dashboard.** This is agent infrastructure; your MCP client is the UI.
- **Not multi-backend.** One adapter done properly beats three done shallowly.
  There is an adapter boundary so rules never touch pg-boss SQL directly, which
  keeps a second adapter *possible* — it is not a promise that one is coming.
- **Not a writer.** It will not retry, cancel, or purge anything.

## Roadmap

- [x] Read-only database layer, schema probe, CI
- [x] The read-only tool surface
- [x] The diagnosis engine
- [x] A `docker compose up` demo with a chaos worker
- [ ] Opt-in write tools (`retry_job`, `cancel_job`) behind an explicit flag
- [ ] Log-provider correlation, so findings can cite application logs
- [ ] A second adapter, if the pg-boss story earns it

## Development

```bash
npm install
npm run verify     # lint + typecheck + test + build
```

The suite drives the database layer through a scripted fake client and the rules
through fixtures reconstructing each motivating incident, so it runs with no
Postgres, no containers, and no network. For a real end-to-end run, use
[`examples/demo`](examples/demo).

## License

MIT
