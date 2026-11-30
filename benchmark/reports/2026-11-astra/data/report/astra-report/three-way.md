Scoring rules version 14 (hash acea362463bc) for every row. Tokens are means per first attempt, with the number of reviews that reported that kind; list prices are from benchmark/outside/prices.json; the dollar figure a tool reported is shown apart.

## planted

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 42 | 96/102 (94.1%) | 139/158 (88.0%) to 158/158 (100.0%) | 4/4 (100.0%) | 90 s | 84 s | 0 | 0 | 0 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 51,172 (42 reviews) | 239,842 (42 reviews) | 0 (42 reviews) | 4,927 (42 reviews) | 217 (42 reviews) | $0.9979 (42 of 42 priced) | $41.91 over 42 attempts | not measured |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 17.1 | 12.0 | 8.3 s | 4.7 s | 21.3 s | not measured | 100% | 42 of 42 |

## aacr

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 70 | 0/512 (0.0%) | 0/153 (0.0%) to 153/153 (100.0%) | not measured | 246 s | 134 s | 2 | 3 | 5 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 141,757 (68 reviews) | 648,617 (68 reviews) | 0 (68 reviews) | 7,654 (68 reviews) | 390 (68 reviews) | $2.45 (68 of 70 priced) | $206.86 over 75 attempts | $0.0000 |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| gpt-6-astra (codex) | 23.7 | 19.5 | 10.5 s | 6.8 s | 19.2 s | not measured | 100% | 70 of 70 |
