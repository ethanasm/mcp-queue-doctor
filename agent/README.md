# mcp-queue-doctor triage agent

An on-call triage loop built on [mcp-queue-doctor](../README.md). It polls
`diagnose`, investigates each new finding with the read-only tools, and
proposes one specific fix with the write tools (or, often, no write at all). Then
it **stops and waits for a human**. Nothing is written until someone approves,
and what gets written is exactly what they were shown.

```
poll ──► diagnose ──► for each new finding (warning or worse, not already open)
                        │
                        ▼
                    analyse ── Claude, read-only tools only ──► assessment, human steps, proposal
                        │
                    validate ── same queue as the finding? every id seen in a tool result? ≤ 50 ids?
                        │
           none ◄───────┴──────► preview ── the server's own confirmation text (writes nothing)
             │                      │
             ▼                      ▼
          report                approval ── interrupt(): parked in SQLite, process may exit
                                    │
                         reject ◄───┴───► approve
                           │                 │
                           ▼                 ▼
                        report            execute ── re-preview; if the plan moved, ask again
                                             │        otherwise confirm with a fresh token
                                             ▼
                                          report ── markdown incident note
```

## Why it is shaped like this

- **The model never holds a write.** Claude gets the server's read-only tools
  (filtered on `readOnlyHint` *and* by name, so a mis-annotated write tool is
  still excluded). Previewing and confirming are plain graph nodes, and confirm
  is only reachable through the approval interrupt.
- **The proposal is checked by code, not trusted.** The queue must match the
  finding, ids are deduplicated and capped, and every id must have appeared in a
  tool result the model actually read. A failed check turns the proposal into
  "no write" and says why in the incident note.
- **Approval is durable.** LangGraph's `interrupt()` with the SQLite checkpointer
  parks the run. `approve` can come from another shell, hours later, after the
  MCP server has restarted.
- **The confirmation token never leaves the node that uses it.** It is stripped
  before anything is checkpointed or shown to the model. Because a restart
  invalidates the token, approving re-previews: if the set of rows that would
  change is the same, it confirms with a fresh token; if it moved, it asks the
  human again with the new preview (at most three rounds).
- **One incident per problem.** A ledger keyed on `rule|queue` stops a finding
  that is still pending, or that was handled within the cooldown, from being
  raised again. A failed analysis (the model was unreachable, say) is recorded
  and retried on the next poll, and does not block the other findings.

The framework choice (LangGraph over the Claude Agent SDK) and the rest of the
reasoning are in the project's design notes.

## Run it

Build the server first (`npm run build` at the repo root), then:

```bash
cd agent
npm install
export ANTHROPIC_API_KEY=...
export QUEUE_DOCTOR_DATABASE_URL=postgres://demo:demo@127.0.0.1:55432/demo
export QUEUE_DOCTOR_WRITE_DATABASE_URL=$QUEUE_DOCTOR_DATABASE_URL   # omit to stay read-only

npm run triage -- poll                    # one cycle
npm run triage -- watch --interval 60     # until Ctrl-C
npm run triage -- pending                 # what is waiting for you
npm run triage -- show <incident-id>
npm run triage -- approve <incident-id> [--by you] [--note "..."]
npm run triage -- reject  <incident-id> [--note "wait for the quota reset"]
```

Without `QUEUE_DOCTOR_WRITE_DATABASE_URL` the server starts read-only, the
agent still investigates and writes incident notes, and any write proposal ends
as `not_executed`, with the note saying the server answered `writes_disabled`.

Incident notes land in `.triage/incidents/<id>.md`.

| Variable | Default | Purpose |
|:---|:---|:---|
| `QUEUE_DOCTOR_DATABASE_URL` | — | **Required.** Passed to the server |
| `QUEUE_DOCTOR_WRITE_DATABASE_URL` | — | Enables the server's write tools (adds `--allow-writes`) |
| `QUEUE_DOCTOR_BACKEND`, `QUEUE_DOCTOR_SCHEMA`, … | — | Any `QUEUE_DOCTOR_*` is passed through to the server |
| `TRIAGE_SERVER_ENTRY` | `../dist/index.js` | Server entry point to launch over stdio |
| `TRIAGE_STATE_DIR` | `.triage` | Checkpoints, ledger and incident notes |
| `TRIAGE_MODEL` | `claude-opus-5-5` | Model for the analysis |
| `TRIAGE_EFFORT` | `medium` | `low` / `medium` / `high` / `xhigh` / `max` |
| `TRIAGE_MAX_TURNS` | `8` | Tool-use turns per finding before it must answer |
| `TRIAGE_MIN_SEVERITY` | `warning` | `info` / `warning` / `critical` |
| `TRIAGE_COOLDOWN_HOURS` | `6` | How long a handled finding stays quiet |

## Tests

```bash
npm test          # graph, validation, ledger, durability; no model, no database
```

The end-to-end test runs the built server with writes enabled against a
throwaway local database seeded by the demo's chaos script, with a scripted
analyst in place of the model. It checks that nothing is written before
approval, that a rejection writes nothing, and that an approval changes exactly
the previewed rows:

```bash
(cd ../examples/demo && npm install)
TRIAGE_E2E_DATABASE_URL=postgres://demo:demo@127.0.0.1:55432/demo npm run test:e2e
```

It refuses any URL that is not loopback.
