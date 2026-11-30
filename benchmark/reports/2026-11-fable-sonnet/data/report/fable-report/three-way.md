Scoring rules version 14 (hash acea362463bc) for every row. Tokens are means per first attempt, with the number of reviews that reported that kind; list prices are from benchmark/outside/prices.json; the dollar figure a tool reported is shown apart.

## planted

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 42 | 102/102 (100.0%) | 167/210 (79.5%) to 210/210 (100.0%) | 4/4 (100.0%) | 66 s | 62 s | 0 | 0 | 0 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 20 (42 reviews) | 114,951 (42 reviews) | 38,389 (42 reviews) | 12,851 (42 reviews) | not reported | $1.15 (42 of 42 priced) | $48.36 over 42 attempts | $48.36 |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 9.3 | 8.0 | 12.2 s | 6.0 s | 27.6 s | 1.9 s | 100% | 42 of 42 |

## aacr

| Model | Reviews | Recall | Precision (lower to upper) | Clean rate | Wall time mean | Wall time median | Failed | Incomplete | Retries |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 70 | 0/512 (0.0%) | 0/307 (0.0%) to 307/307 (100.0%) | not measured | 122 s | 110 s | 0 | 0 | 0 |

| Model | Fresh input | Cache read | Cache write | Output | Thinking (part of output) | List price per review | List price total | Reported by the tool |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 36 (70 reviews) | 464,072 (70 reviews) | 177,510 (70 reviews) | 24,146 (70 reviews) | not reported | $3.90 (70 of 70 priced) | $272.94 over 70 attempts | $272.94 |

| Model | Model calls per review, mean | Median | Per-call latency, mean | Median | p90 | Time to first token, median | Model share of model plus tool time | Reviews with calls recorded |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-fable-5-2 (claude) | 16.7 | 13.0 | 13.1 s | 8.3 s | 30.3 s | 1.9 s | 100% | 70 of 70 |
