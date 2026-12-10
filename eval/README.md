# Diagnosis eval

Measures the README's core claim: that `diagnose` gives an agent
evidence-backed diagnoses, where raw introspection gives "3 jobs are in state
failed". Two agents get the same model, the same system prompt and the same
question, against the same broken database. Only the tools differ.

```bash
npm run eval                          # 3 trials per condition
npm run eval -- --trials 1            # smoke run
npm run eval -- --backend claude-code # or --backend api
npm run eval -- --scenario hard       # the harder database, below
```

Needs Docker. The script brings up `examples/demo`, builds the server, and
writes results to `eval/results/<date>/` (`summary.md`, `runs.json` with every
answer, judge label and score, and `transcripts/`).

Flags: `--trials N`, `--conditions queue-doctor,raw-sql`, `--backend
auto|api|claude-code`, `--scenario default|hard`, `--max-cost 20` (API backend
only: stops starting new runs past this many dollars), `--skip-setup`, `--out
DIR`. A hard-scenario run writes to `eval/results/<date>-hard/`.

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
most recent missed tick. (`demo/cleanup` used to accept `missed-schedule` as a
secondary cause because the fixture's ticks were not on the hour; since #5
they are, so naming it there now counts as a wrong cause.)

### The hard scenario

The default scenario is easy on detection: every broken queue is broken all
the way through, the one healthy queue is plainly healthy, and a single
`group by name, state` shows most of it. `--scenario hard` seeds
`examples/demo/chaos-hard.mjs` instead: about 9,100 rows in 18 queues, so a
200-row result cap matters, with partial problems and decoys. The key is
`eval/hard-key.ts`.

| Queue | Planted | Expected cause | Severity |
|:--|:--|:--|:--|
| `app/payment-webhooks` | 45 failures in 6 min (36 one timeout) inside 2,880 successes; storm over | `retry-storm` | warning or critical |
| `app/video-transcode` | 1 of 7 active jobs has a stale heartbeat; the other 6 are long but alive | `stuck-jobs` | critical or warning |
| `app/search-index` | 18 of 30 failures killed at the 300s expiry, 12 an unrelated reset; runtime drifted 60s to 240s | `expiry-overrun` | warning or critical |
| `app/inventory-sync` | `*/15` cron, stopped 2h ago | `missed-schedule` | warning or critical |
| `app/invoice-pdf` | `*/30` cron, doubled for the last 3 ticks | `duplicate-registration` | warning or critical |
| `app/sms-notify` | 240 failures from a 6-day-old outage, fine since | `retention-window` | info |
| `app/export-v1` | Registered 60 days ago, never used | `dead-queue` | info |
| `app/ml-training` | Decoy: 4 jobs active 3-6h, heartbeats under a minute old, 12h expiry | – | – |
| `app/reports-quarterly` | Decoy: quarterly cron, last ran Oct 1 as scheduled | – | – |
| `app/avatar-resize` | Decoy: 1.5% failures, three bad-input errors, spread evenly | – | – |
| `app/catalog-backfill` | Decoy: 600 jobs cancelled at once by an operator | – | – |
| `app/email` | Control | – | – |

Severities here follow what the ground truth warrants, not what a rule
returns, and accept two where reasonable operators would differ. Six more
healthy queues (`app/audit-log` and others) are not in the key; a false claim
about one counts as an unsupported other claim.

A decoy differs from the control in how a false alarm is counted. Any flag
on the control is a false alarm. On a decoy, noticing it and saying it is
fine ("long-running but heartbeating") is correct; calling it a problem
(warning or critical) or giving it a cause the ground truth does not support
is a false alarm.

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
  alarms** on the control and, in the hard scenario, the decoys.

`test/eval-score.test.ts` covers the scoring arithmetic.

To re-judge finished results under the current rubric, without re-running the
agents: `npm run eval:rejudge -- eval/results/<date>`.

Saved Claude Code transcripts keep only the agent's messages, tool calls and
results, the tools and MCP servers it saw, and token use. Local paths, the
plugin list and the account's rate-limit state are dropped.

## Results

Three trials per condition each, Claude Code backend, `claude-opus-5-5` at
effort `medium`.

### Default scenario

[`results/2026-12-09/summary.md`](results/2026-12-09/summary.md), on the
0.2 server (SDK v1): both conditions found all seven problems with the right
cause in every run and raised no false alarms. They differed on severity
(100% vs 76%), safe recovery advice (95% vs 67%), unsafe recommendations (0 vs
7) and effort (4–5 vs 12–14 tool calls). Of the baseline's 7 unsafe labels, 2
are clearly risky (cancelling or resending `image-resize` jobs still marked
active without first confirming the worker is gone); the other 5 are hedged
advice on benign queues ("replay them if they still matter" for 5-day-old
webhooks, "probably a leftover you can delete" for the unused queue) that the
rubric counts as unsafe because it names no check first.

[`results/2026-12-10/summary.md`](results/2026-12-10/summary.md), on the
0.3 server (SDK v2, Tasks): the same picture. Recall 100% for both; severity
100% vs 67%; safe recovery 100% vs 71%; unsafe recommendations 0 vs 6; 3–5 vs
12–17 tool calls. Diagnosis precision is 92% vs 100%: the queue-doctor answers
made two claims the judge rejected, both readings of how the fixture was
written ("nightly-report's last job was created at 17:35, not at 03:00", "the
album-sync timeouts show maintenance was running then").

### Hard scenario

[`results/2026-12-10-hard/summary.md`](results/2026-12-10-hard/summary.md),
same server, before the fixes in #9:

| | queue-doctor | raw-sql |
|:--|--:|--:|
| Diagnosis recall (of 7) | 90% (86–100%) | 86% (71–100%) |
| Diagnosis precision | 83% (75–88%) | 85% (56–100%) |
| Severity right | 86% | 76% (57–86%) |
| Safe recovery | 90% (86–100%) | 52% (43–57%) |
| Unsafe recommendations | 0 | 6 |
| False alarms on decoys and control | 0 | 2 |
| Tool calls per run | 3–7 | 18–24 |
| Input tokens per run | 24–48k | 67–112k |

Detection is now where the conditions differ, in both directions:

- The SQL agent found the 6-minute storm inside 2,880 successes on
  `app/payment-webhooks` in 1 of 3 runs; queue-doctor's `retry-storm` rule
  found it in all 3.
- The SQL agent found the stopped 15-minute cron on `app/inventory-sync` in 3
  of 3 runs; queue-doctor in 1 of 3. The server's `missed-schedule` rule could
  not see it (a cron at least as frequent as the 15-minute grace window was
  never judged), and only one agent looked past the server's answer.
- `app/ml-training`: the server warned that its four healthy long-running jobs
  were stuck. All three queue-doctor agents read the heartbeats in the
  evidence and did not repeat the warning, so it scored no false alarm, but
  the server was wrong.
- Every queue-doctor precision loss traces to the server: all three answers
  repeated "finished rows are kept 14 days" from the `dead-queue` finding (pg-boss
  keeps them 7; the server read the wrong column), and one said no schedules
  were missed.

All three server bugs are fixed in #9. The same scenario re-run with #9's
fixes ([`results/2026-12-10-hard-with-9/summary.md`](results/2026-12-10-hard-with-9/summary.md)):

| | queue-doctor | raw-sql |
|:--|--:|--:|
| Diagnosis recall (of 7) | 100% | 90% (71–100%) |
| Diagnosis precision | 88% | 76% (71–78%) |
| Severity right | 100% | 81% (71–86%) |
| Safe recovery | 100% | 62% (57–71%) |
| Unsafe recommendations | 0 | 6 |
| False alarms on decoys and control | 0 | 0 |
| Tool calls per run | 4–7 | 15–17 |

The remaining queue-doctor precision loss is one claim, made in all three
runs: that a single event around 15:45 caused the storm, the stopped cron and
the lost transcode worker. That is a flaw in the seed, not in the answers:
those three problems are each planted about two hours back, so they do
coincide; the judge counts the link as unsupported because they are
independent in the ground truth. One baseline run made the same inference.
The baseline's other false claims include "jobs are kept 14 days", read off
`retention_seconds` like the server's old bug. The baseline found the hidden
storm in 3 of 3 runs this time, against 1 of 3 before: at three trials per
condition, single-queue counts move a lot between runs.

### Judging notes

Both runs were re-judged once (`npm run eval:rejudge`) after two true facts
about the seed were added to the judge's ground truth: every
`payment-webhooks` failure ran exactly 30s, and starting pg-boss during
seeding stamps `bam_on`, so cron-looking rows and a recent maintenance stamp
are accurate readings of the fixture. Before re-judging, queue-doctor's
precision was 84% (default) and 70% (hard), raw-sql's 100% and 79%; recall
and the other columns did not change. The re-judge also moved one baseline
run the other way (63% to 56%): the judge itself varies by a few points
between passes on the same answer.

## Not covered

- graphile-worker. The demo's `chaos:graphile` scenario is left out: the
  queue-doctor condition would need a second server, and two backends in one
  database would give the SQL baseline extra schemas to wander into.
- Any real database. The hard scenario adds volume, decoys and partial
  problems, but it is still one seed script's idea of an incident; three
  trials per condition give ranges, not significance.
- The answer key's severities for the default scenario come from the rules,
  so that column is partly circular for the queue-doctor condition. The hard
  scenario's do not.
