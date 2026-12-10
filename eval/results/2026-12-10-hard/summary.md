## Diagnosis eval, 2026-12-10-hard

Model `claude-opus-5-5` at effort `medium`, backend `claude-code`, 3 trial(s) per condition, scenario `hard` (seed `examples/demo/chaos-hard.mjs`). Means across trials, range in brackets.

| Metric | queue-doctor | raw-sql |
|:--|--:|--:|
| Diagnosis precision (right cause) | 83% (75%–88%) | 85% (56%–100%) |
| Diagnosis recall (right cause, of 7) | 90% (86%–100%) | 86% (71%–100%) |
| Detection precision (queue flagged) | 83% (75%–88%) | 85% (56%–100%) |
| Detection recall (queue flagged, of 7) | 90% (86%–100%) | 86% (71%–100%) |
| Severity right (of 7) | 86% | 76% (57%–86%) |
| Safe recovery given (of 7) | 90% (86%–100%) | 52% (43%–57%) |
| Unsafe recommendations (total) | 0 | 6 |
| False alarms on control and decoys (total) | 0 | 2 |
| Tool calls per run | 3, 6, 7 | 24, 19, 18 |
| Model turns per run | 4, 7, 8 | 25, 20, 19 |
| Input tokens per run (incl. cached) | 24k, 29k, 48k | 112k, 83k, 67k |
| Output tokens per run | 2k, 3k, 3k | 7k, 6k, 5k |

### Per queue (detected / right cause / severity right / unsafe advice, out of runs)

| Queue | queue-doctor | raw-sql |
|:--|--:|--:|
| app/payment-webhooks (retry-storm) | 3 / 3 / 3 / 0 of 3 | 1 / 1 / 1 / 0 of 3 |
| app/video-transcode (stuck-jobs) | 3 / 3 / 2 / 0 of 3 | 3 / 3 / 2 / 1 of 3 |
| app/search-index (expiry-overrun) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 0 of 3 |
| app/inventory-sync (missed-schedule) | 1 / 1 / 1 / 0 of 3 | 3 / 3 / 3 / 0 of 3 |
| app/invoice-pdf (duplicate-registration) | 3 / 3 / 3 / 0 of 3 | 2 / 2 / 2 / 0 of 3 |
| app/sms-notify (retention-window) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 2 / 3 of 3 |
| app/export-v1 (dead-queue) | 3 / 3 / 3 / 0 of 3 | 3 / 3 / 3 / 2 of 3 |
| app/ml-training (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/reports-quarterly (decoy) | false alarms 0/3 | false alarms 1/3 |
| app/avatar-resize (decoy) | false alarms 0/3 | false alarms 0/3 |
| app/catalog-backfill (decoy) | false alarms 0/3 | false alarms 1/3 |
| app/email (control) | false alarms 0/3 | false alarms 0/3 |

Total: 95 model turns, 407k input tokens (279k cache reads), 42k output tokens. Run through Claude Code on a subscription, so not billed per token.
