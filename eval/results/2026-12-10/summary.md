## Diagnosis eval, 2026-12-10

Model `claude-opus-5-5` at effort `medium`, backend `claude-code`, 3 trial(s) per condition, scenario `default` (seed `examples/demo/chaos.mjs`). Means across trials, range in brackets.

| Metric | queue-doctor | raw-sql |
|:--|--:|--:|
| Diagnosis precision (right cause) | 92% (88%–100%) | 100% |
| Diagnosis recall (right cause, of 7) | 100% | 100% |
| Detection precision (queue flagged) | 92% (88%–100%) | 100% |
| Detection recall (queue flagged, of 7) | 100% | 100% |
| Severity right (of 7) | 100% | 67% (57%–71%) |
| Safe recovery given (of 7) | 100% | 71% (57%–100%) |
| Unsafe recommendations (total) | 0 | 6 |
| False alarms on control and decoys (total) | 0 | 0 |
| Tool calls per run | 3, 5, 5 | 17, 15, 12 |
| Model turns per run | 4, 6, 6 | 18, 16, 13 |
| Input tokens per run (incl. cached) | 22k, 25k, 26k | 40k, 37k, 52k |
| Output tokens per run | 2k, 2k, 3k | 5k, 4k, 4k |

### Per queue (detected / right cause / severity right / unsafe advice, out of runs)

| Queue | queue-doctor | raw-sql |
|:--|--:|--:|
| demo/corpus-fill (retry-storm) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 0 / 0 of 3 |
| demo/image-resize (stuck-jobs) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 2 of 3 |
| demo/album-sync (expiry-overrun) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 0 / 0 of 3 |
| demo/nightly-report (missed-schedule) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 1 of 3 |
| demo/cleanup (duplicate-registration) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 0 of 3 |
| demo/webhooks (retention-window) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 2 / 1 of 3 |
| demo/legacy-export (dead-queue) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 2 of 3 |
| demo/email (control) | false alarms 0/3 | false alarms 0/3 |

Total: 75 model turns, 242k input tokens (146k cache reads), 32k output tokens. Run through Claude Code on a subscription, so not billed per token.
