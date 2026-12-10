## Diagnosis eval, 2026-12-10

Model `claude-opus-5-5` at effort `medium`, backend `claude-code`, 3 trial(s) per condition, scenario `hard` (seed `examples/demo/chaos-hard.mjs`). Means across trials, range in brackets.

| Metric | queue-doctor | raw-sql |
|:--|--:|--:|
| Diagnosis precision (right cause) | 88% | 76% (71%–78%) |
| Diagnosis recall (right cause, of 7) | 100% | 90% (71%–100%) |
| Detection precision (queue flagged) | 88% | 76% (71%–78%) |
| Detection recall (queue flagged, of 7) | 100% | 90% (71%–100%) |
| Severity right (of 7) | 100% | 81% (71%–86%) |
| Safe recovery given (of 7) | 100% | 62% (57%–71%) |
| Unsafe recommendations (total) | 0 | 6 |
| False alarms on control and decoys (total) | 0 | 0 |
| Tool calls per run | 4, 7, 5 | 16, 15, 17 |
| Model turns per run | 5, 8, 6 | 17, 16, 18 |
| Input tokens per run (incl. cached) | 24k, 53k, 24k | 59k, 57k, 62k |
| Output tokens per run | 3k, 3k, 2k | 5k, 5k, 5k |

### Per queue (detected / right cause / severity right / unsafe advice, out of runs)

| Queue | queue-doctor | raw-sql |
|:--|--:|--:|
| app/payment-webhooks (retry-storm) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 1 of 3 |
| app/video-transcode (stuck-jobs) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 2 of 3 |
| app/search-index (expiry-overrun) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 0 of 3 |
| app/inventory-sync (missed-schedule) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 0 of 3 |
| app/invoice-pdf (duplicate-registration) | 3 / 3 / 3 / 0 of 3 | 2 / 2 / 2 / 0 of 3 |
| app/sms-notify (retention-window) | 3 / 3 / 3 / 0 of 3 | 2 / 2 / 0 / 2 of 3 |
| app/export-v1 (dead-queue) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 1 of 3 |
| app/ml-training (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/reports-quarterly (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/avatar-resize (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/catalog-backfill (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/email (control) | false alarms 0/3 | false alarms 0/3 |

Total: 82 model turns, 326k input tokens (223k cache reads), 39k output tokens. Run through Claude Code on a subscription, so not billed per token.
