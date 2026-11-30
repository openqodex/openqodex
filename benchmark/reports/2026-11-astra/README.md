# GPT-6 Astra against the Opus 5.5 baseline, 30 November 2026

GPT-6 Astra (`gpt-6-astra`) reviewed the same cases as the 21 November three-way run, through Codex at medium effort, graph on, two repeats. Opus 5.5 is the baseline. Fable 5.2 and Sonnet 5.5 are copied from the 30 November run on branch `p/bench-fable-sonnet`. Every row is scored under rules version 14 (hash `acea362463bc`).

| Model | Planted bugs caught, of 102 | Human comments matched, 35 real PRs | False alarms on clean code, of 4 | List price per planted review | Seconds per planted review, mean | Findings per real-PR review | Run on |
|---|---|---|---|---|---|---|---|
| Claude Opus 5.5 (baseline) | 101 | 12.6% | 0 | $0.52 | 65 | 3.44 (241 / 70) | 2026-11-21 |
| Claude Fable 5.2 | 102 | 14.8% | 0 | $1.15 | 66 | 4.39 (307 / 70) | 2026-11-30 |
| Claude Sonnet 5.5 | 101 | 7.8% | 0 | $0.21 | 35 | 2.11 (148 / 70) | 2026-11-30 |
| GPT-6 Astra | 96 | 7.4% | 0 | $1.00 | 90 | 2.19 (153 / 70) | 2026-11-30 |

Sources for Astra: `data/report/astra-report/three-way.md` lines 7, 11 and 21, and `data/score-outside/astra-aacr-outside.txt` line 354 (semantic recall). The other rows come from `benchmark/reports/2026-11-fable-sonnet/README.md` lines 7 to 9 on branch `p/bench-fable-sonnet`, which names their sources.

## Totals at list price

| Run | Reviews | List price | On the clock (UTC) |
|---|---|---|---|
| Astra planted | 42 / 42 complete | $41.91 | 04:51 to 05:23 |
| Astra real PRs | 70 first attempts: 65 complete, 3 incomplete, 2 failed; 5 reruns | $206.86 over 75 attempts | 05:25 to 07:17 |
| Smoke run (one review) | 1 | $0.80 | |
| GPT-5.2 judge, billed (Azure) | | $0.17 | 07:18 to 07:24 |

Total at list price: $249.74. All Codex dollars are list prices; the subscription login billed nothing per call (`metered: false` in each wave journal). Clock times are the first launch and last finish in each run's `budget.jsonl`, and the judge wave journal.

## What differed from the baseline

- Codex CLI 0.172.0 here, 0.171.0 for the 21 November Sol run. The OpenQodex CLI bundle is the same file as the Fable and Sonnet run (`bin.js` sha256 starts `cd98a3446042ce20`).
- Started without `--three-way`, which pins Sol. Effort came from `OPENQODEX_CODEX_EFFORT=medium`. The live Codex processes carried `-c model_reasoning_effort="medium"`, and each review's rollout names `gpt-6-astra` and effort medium. The run manifests do not record the requested effort, so the report rows say "(codex)" without "medium effort".
- `--max-usd 150` for planted and 450 for real PRs, instead of 200. Codex reports no dollars, so the runner never counted spend against either cap. The caps are stop lines only.
- Scored with the version 14 scorer and practice converter from branch `p/agy-quota` (commit `7f2ef0d2`). The report ran from this branch, because only this branch's price file has the Astra row; `three-way.mjs` is the same file on both.
- `PATH` put Homebrew Ruby 4.0.10 first, as in the last run.

## Failed and cut-off reviews

Five real-PR first attempts, all repeat 1, stopped at the review timeout. Their sessions started a turn and then sent nothing more. Each got the runner's one built-in rerun, which completed; rules version 14 scores the first attempt, so the reruns are left out of the table.

| Pull request | First attempt | Rerun |
|---|---|---|
| mrdoob three.js 30076 | failed, 1412 s | complete, 2 findings |
| ollama 9746 | failed, 1221 s | complete, 8 findings |
| ollama 9654 | incomplete, 2 findings, 1300 s | complete, 7 findings |
| lvgl 8689 | incomplete, 1801 s | complete, 16 findings |
| microsoft typescript-go 1000 | incomplete, 1810 s | complete, 2 findings |

One session in ollama 9746 repeat 2 logged one "429 Too Many Requests" reconnect inside Codex, then finished; that review completed. Whether the silent sessions were throttling is an assumption, untested. Why three timed out before 1800 s is not known.

## Known flaws carried over

- One Opus real-PR review (lvgl 7602, repeat 2) was cut off and never rerun; it counts as failed in the baseline.
- Two repeats per case is a small sample.
- The five cut-off Astra first attempts count as empty in the real-PR match rate, which pulls Astra's 7.4% down.
