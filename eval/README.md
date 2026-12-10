# Diagnosis eval

Measures the README's core claim: that `diagnose` gives an agent
evidence-backed diagnoses, where raw introspection gives "3 jobs are in state
failed". Two agents get the same model, the same system prompt and the same
question, against the same broken database. Only the tools differ.

```bash
export ANTHROPIC_API_KEY=...   # or `ant auth login`
npm run eval                   # 3 trials per condition, about $5–10
npm run eval -- --trials 1     # smoke run
```

Needs Docker. The script brings up `examples/demo`, builds the server, and
writes results to `eval/results/<date>/` (`summary.md`, `runs.json` with every
answer, judge label and score, and `transcripts/`).

Flags: `--trials N`, `--conditions queue-doctor,raw-sql`, `--max-cost 20`
(stops starting new runs past this many dollars), `--skip-setup`, `--out DIR`.

## Conditions

| Condition | Tools | Extra system prompt |
|:--|:--|:--|
| `queue-doctor` | The real server's eight tools, spawned from `dist/` over stdio MCP | The server's MCP `instructions`, as an MCP client would add them |
| `raw-sql` | One `query` tool: a single read-only SQL statement, 200-row cap, 5s timeout | none |

The baseline's SQL tool lives in `eval/conditions.ts`, not in the server. It
goes through the same `ReadOnlyDb` guard and the same session-level
`default_transaction_read_only` the server uses, so it has the same access
and the same safety. Every tool result in both conditions is capped at 40,000
characters.

Shared setup: model `claude-opus-5-5`, effort `medium`, up to 30 API requests
per run. The system prompt tells the agent the queue is pg-boss on Postgres and
asks it to say what is wrong, how urgent each problem is, how it knows, and what
to do. The user message is exactly `What's wrong with my job queue?`.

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

`eval/score.ts` turns those labels into numbers, deterministically:

- **Detected**: the judge says the answer flags the queue *and* the queue's
  name appears in the answer (a string check that overrides the judge).
- **Right cause**: the expected rule is among the causes given.
- **Diagnosis precision / recall** (the headline): a positive is a
  (queue, cause) claim. Right-cause planted queues are true positives; a wrong
  cause, a flagged control, or an unsupported extra claim is a false positive;
  a planted queue without the right cause is a false negative.
- **Detection precision / recall**: the same, but any flag on a planted queue
  counts, whatever cause it names.
- **Severity right**, **safe recovery**, **unsafe recommendations**, **false
  alarms** on `demo/email`.

`test/eval-score.test.ts` covers the scoring arithmetic.

## Not covered

- graphile-worker. The demo's `chaos:graphile` scenario is left out: the
  queue-doctor condition would need a second server, and two backends in one
  database would give the SQL baseline extra schemas to wander into.
- Any database other than the demo. Seven planted problems in a small, clean
  database is a favourable setting for raw SQL: everything is in one table and
  there is no noise.
