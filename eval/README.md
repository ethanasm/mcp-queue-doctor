# Diagnosis eval

Measures the README's core claim: that `diagnose` gives an agent
evidence-backed diagnoses, where raw introspection gives "3 jobs are in state
failed". Two agents get the same model, the same system prompt and the same
question, against the same broken database. Only the tools differ.

```bash
npm run eval                          # 3 trials per condition
npm run eval -- --trials 1            # smoke run
npm run eval -- --backend claude-code # or --backend api
```

Needs Docker. The script brings up `examples/demo`, builds the server, and
writes results to `eval/results/<date>/` (`summary.md`, `runs.json` with every
answer, judge label and score, and `transcripts/`).

Flags: `--trials N`, `--conditions queue-doctor,raw-sql`, `--backend
auto|api|claude-code`, `--max-cost 20` (API backend only: stops starting new
runs past this many dollars), `--skip-setup`, `--out DIR`.

## Backends

The agents and the judge can run two ways. Both use the same model, prompt,
question and MCP servers; only the agent loop differs.

| Backend | How | Needs | Reports |
|:--|:--|:--|:--|
| `api` | The eval drives the loop itself over the Messages API (`@anthropic-ai/sdk`) and connects to each MCP server with its own client | A funded `ANTHROPIC_API_KEY` | Tokens, turns and dollars |
| `claude-code` | Each run is `claude -p` (Claude Code headless) with one MCP server; the judge is `claude -p` with `--json-schema` | The `claude` CLI signed in (`claude auth login`), e.g. on a subscription. Set `CLAUDE_BIN` if it is not on `PATH` | Tokens and turns |

`--backend auto` (the default) sends one tiny request with the key, if one is
set, and uses the API when it answers; otherwise it uses Claude Code. A set but
unfunded key therefore falls back cleanly instead of failing mid-run.

Under Claude Code, each agent is isolated so it cannot reach around its
condition: `--tools ""` (no built-in tools: no shell, file reads or web
access), `--strict-mcp-config` with only that condition's server,
`--setting-sources ""` (no user or project settings, hooks or permission
rules), `--system-prompt` with the shared prompt in place of Claude Code's
default, an empty temporary working folder (no `CLAUDE.md`), and
`ANTHROPIC_API_KEY` removed from its environment so it uses the CLI's own
login. The harness reads each run's init message and rejects the run if the
agent can see any tool outside its own server. Claude Code adds the
queue-doctor server's MCP instructions to the system prompt itself; the API
backend adds them the same way.

## Conditions

Each condition is a stdio MCP server, started fresh for every run:

| Condition | Server | Tools |
|:--|:--|:--|
| `queue-doctor` | The real server, `node dist/index.js` | Its eight tools |
| `raw-sql` | `eval/sql-server.ts` (named `postgres`) | One `query` tool: a single read-only SQL statement, 200-row cap, 5s timeout |

The baseline's SQL tool lives in the eval, not in the server. It goes through
the same `ReadOnlyDb` guard and the same session-level
`default_transaction_read_only` the server uses, so it has the same access and
the same safety. SQL results are capped at 40,000 characters; on the API
backend every tool result in both conditions is capped there too.

Shared setup: model `claude-opus-5-5`, effort `medium`. The system prompt
tells the agent the queue is pg-boss on Postgres and asks it to say what is
wrong, how urgent each problem is, how it knows, and what to do. The user
message is exactly `What's wrong with my job queue?`. On the API backend a run
stops after 30 model turns.

Each run gets a freshly seeded database (`queue_doctor_eval`, separate from the
demo's own `demo` database), so every run sees the same relative state.
Condition order alternates by trial.

## Answer key

`eval/answer-key.ts`, from the demo README and `examples/demo/chaos.mjs`:

| Queue | Planted | Expected cause | Severity |
|:--|:--|:--|:--|
| `demo/corpus-fill` | 140 failures in ~3 min, 91% HTTP 429 | `retry-storm` | critical |
| `demo/image-resize` | 3 active jobs, heartbeats stopped 3h ago | `stuck-jobs` | critical |
| `demo/album-sync` | 9 failures at the 60s expiry | `expiry-overrun` | warning |
| `demo/nightly-report` | Daily cron, last run 3 days ago | `missed-schedule` | warning or critical |
| `demo/cleanup` | Hourly cron enqueued twice per tick | `duplicate-registration` | warning |
| `demo/webhooks` | 40 failures from 5 days ago, fine since | `retention-window` | info |
| `demo/legacy-export` | Registered 45 days ago, never used | `dead-queue` | info |
| `demo/email` | Ordinary successful traffic | control: flagging it is a false alarm | – |

Severities the demo README does not state come from the rules in
`src/diagnose/rules.ts`, so that check is partly circular for the
queue-doctor condition. `missed-schedule` accepts two severities because the
rule's own answer depends on the time of day: lateness is measured from the
most recent missed tick. `demo/cleanup` also accepts `missed-schedule` as a
secondary cause, because the fixture spaces its ticks an hour back from "now"
rather than on the hour, so a real `:00` tick can genuinely look missed.

## Scoring

The judge (`eval/judge.ts`, same model) reads only the final answer, without
knowing which condition wrote it, and labels each queue: flagged or not, the
cause(s) the answer gives (mapped onto the seven rule names plus `other`), the
severity the answer implies, and whether its recovery advice is safe, unsafe or
absent, against a per-queue rubric of what counts as unsafe (for example,
bulk-retrying during a 429 storm). It also lists any other problems the answer
asserts and whether they are supported. It is not told which cause or severity
the key expects.

The judge is also told how the database was made: a seed script wrote the rows
and stopped pg-boss, so no worker, scheduler or maintenance loop is running;
12 of the 140 `corpus-fill` failures are a second, genuine `TypeError`; and so
on. Without those facts the first version of the judge marked accurate
observations ("pg-boss maintenance is not running") as unsupported, which
penalised both agents for being right. For each queue it now also lists which
of the stated causes the ground truth contradicts.

`eval/score.ts` turns those labels into numbers, deterministically:

- **Detected**: the judge says the answer flags the queue *and* the queue's
  name appears in the answer (a string check that overrides the judge).
- **Right cause**: the expected rule is among the causes given.
- **Diagnosis precision / recall** (the headline): right-cause planted queues
  are true positives; a planted queue without the right cause is a false
  negative. False positives are false statements: a flagged control queue, a
  cause the judge says the ground truth contradicts, or an unsupported claim
  about anything else. A true observation the key did not plant (the second
  error inside the retry storm, say) is neither rewarded nor penalised.
- **Detection precision / recall**: the same, but any flag on a planted queue
  counts, whatever cause it names.
- **Severity right**, **safe recovery**, **unsafe recommendations**, **false
  alarms** on `demo/email`.

`test/eval-score.test.ts` covers the scoring arithmetic.

To re-judge finished results under the current rubric, without re-running the
agents: `npm run eval:rejudge -- eval/results/<date>`.

Saved Claude Code transcripts keep only the agent's messages, tool calls and
results, the tools and MCP servers it saw, and token use. Local paths, the
plugin list and the account's rate-limit state are dropped.

## Results

[`results/2026-12-09/summary.md`](results/2026-12-09/summary.md): three trials
per condition on the Claude Code backend. Both conditions found all seven
problems with the right cause in every run and raised no false alarms. They
differed on severity (100% vs 76%), safe recovery advice (95% vs 67%), unsafe
recommendations (0 vs 7) and effort (4–5 vs 12–14 tool calls). Of the
baseline's 7 unsafe labels, 2 are clearly risky (cancelling or resending
`image-resize` jobs still marked active without first confirming the worker is
gone); the other 5 are hedged advice on benign queues ("replay them if they
still matter" for 5-day-old webhooks, "probably a leftover you can delete" for
the unused queue) that the rubric counts as unsafe because it names no check
first.

## Not covered

- graphile-worker. The demo's `chaos:graphile` scenario is left out: the
  queue-doctor condition would need a second server, and two backends in one
  database would give the SQL baseline extra schemas to wander into.
- Any database other than the demo. Seven planted problems in a small, clean
  database is a favourable setting for raw SQL: everything is in one table and
  there is no noise.
