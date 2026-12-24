# retry

Exponential backoff helper for transient failures.

## API

`NextDelay(attempt, base, maxDelay)` computes the exponential wait duration for a 1-based attempt.

- Returns `0` when `attempt <= 0` or `base <= 0`.
- Doubles `base` on each retry, capping at `maxDelay` when `maxDelay > 0`.
