# retry

Exponential backoff helper for transient failures.

## API

`NextDelay(attempt, base, maxDelay)` computes the expontential wait duration for a 1-based attmept.

- Returns `0` for non-positive inputs.
- Doubles `base` on each retry.
