# Fable 5.2 and Sonnet 5.5 against the Opus 5.5 baseline, 30 November 2026

Claude Fable 5.2 and Claude Sonnet 5.5 reviewed the same cases as the 21 November three-way run, through Claude Code at medium effort, graph on, two repeats. Opus 5.5 is the baseline, copied from its scored folders. Every row is scored under rules version 14 (hash `acea362463bc`).

| Model | Planted bugs caught, of 102 | Human comments matched, 35 real PRs | False alarms on clean code, of 4 | List price per planted review | Seconds per planted review, mean | Findings per real-PR review | Run on |
|---|---|---|---|---|---|---|---|
| Claude Opus 5.5 (baseline) | 101 | 12.6% | 0 | $0.52 | 65 | 3.44 (241 / 70) | 2026-11-21 |
| Claude Fable 5.2 | 102 | 14.8% | 0 | $1.15 | 66 | 4.39 (307 / 70) | 2026-11-30 |
| Claude Sonnet 5.5 | 101 | 7.8% | 0 | $0.21 | 35 | 2.11 (148 / 70) | 2026-11-30 |

Sources: `data/report/<model>-report/three-way.md` (planted and real-PR rows), `data/score-outside/<model>-aacr-outside.txt` (last table, semantic recall), and for Opus the published kit on branch `p/bench-data`, `benchmark/reports/2026-11-three-way/data/medium-2026-11-21/three-way/three-way.md` lines 8, 14, 28 and `score-outside/opus-aacr/score.txt` line 356.

## Totals at list price

| Run | Reviews | List price | On the clock (UTC) |
|---|---|---|---|
| Fable planted | 42 / 42 complete | $48.36 | 02:47 to 03:10 |
| Fable real PRs | 70 / 70 complete | $272.94 | 03:13 to 04:02 |
| Sonnet planted | 42 / 42 complete | $8.78 | 04:03 to 04:15 |
| Sonnet real PRs | 70 / 70 complete | $41.23 | 04:17 to 04:38 |
| Smoke runs (one review each) | 2 | $0.87 | |
| Fable planted start stopped after 3 reviews (no price row yet) | 3 | $0.51 | |
| GPT-5.2 judge, billed (Azure) | | $0.52 | |

All Claude dollars are list prices; the subscription login billed nothing per call (`metered: false` in each wave journal).

## What differed from the baseline

- Claude Code 2.1.332 here, 2.1.330 for the baseline. The OpenQodex CLI bundle is the same file (`bin.js` sha256 starts `cd98a3446042ce20` in both worktrees).
- Started without `--three-way`, which pins Opus. Effort came from `OPENQODEX_CLAUDE_EFFORT=medium`. The live review processes carried `--effort medium`, but the run manifests do not record it, so the report rows say "(claude)" without "medium effort".
- Fable's real-PR run used `--max-usd 350` instead of 200. At Fable's list price the 200 cap would have stopped it near review 55 of 70. The cap is a stop line only.
- Scored with the version 14 scorer and practice converter from branch `p/agy-quota` (commit `7f2ef0d2`), the same code that rescored the baseline.
- The three-way report refuses two Claude runs side by side, so each model has its own report and this table joins them by hand.
- `PATH` put Homebrew Ruby 4.0.10 first, because the first Ruby on the default path cannot run on this Mac and brakeman and rubocop need it.

## Known flaws carried over

- One Opus real-PR review (lvgl 7602, repeat 2) was cut off and never rerun; it counts as failed in the baseline.
- Two repeats per case is a small sample.
- The Fable and Sonnet runs had no failed, cut-off or incomplete reviews.
