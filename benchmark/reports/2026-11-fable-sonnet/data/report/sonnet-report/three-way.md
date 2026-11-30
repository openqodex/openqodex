Scoring rules version 14 (hash acea362463bc) for every row. Tokens are means per first attempt, with the number of reviews that reported that kind; list prices are from benchmark/outside/prices.json; the dollar figure a tool reported is shown apart.

## planted

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 42 | 101/102 (99.0%) | 149/165 (90.3%) to 165/165 (100.0%) | 4/4 (100.0%) | 35 s | 34 s | 0 | 0 | 0 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 15 (42 reviews) | 56,480 (42 reviews) | 31,345 (42 reviews) | 7,798 (42 reviews) | not reported | $0.2090 (42 of 42 priced) | $8.78 over 42 attempts | $8.78 |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 6.3 | 6.0 | 8.2 s | 7.3 s | 14.0 s | 2.0 s | 100% | 42 of 42 |

## aacr

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 70 | 0/512 (0.0%) | 0/148 (0.0%) to 148/148 (100.0%) | not measured | 53 s | 51 s | 0 | 0 | 0 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 25 (70 reviews) | 203,253 (70 reviews) | 114,321 (70 reviews) | 11,129 (70 reviews) | not reported | $0.5889 (70 of 70 priced) | $41.23 over 70 attempts | $41.23 |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-sonnet-5-5 (claude) | 11.0 | 9.0 | 7.0 s | 4.9 s | 14.4 s | 1.9 s | 100% | 70 of 70 |
