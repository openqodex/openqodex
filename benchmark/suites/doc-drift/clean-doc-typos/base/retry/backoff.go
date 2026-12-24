package retry

import (
	"math"
	"time"
)

// NextDelay returns the exponential backoff duration for a 1-based attempt.
// Non-positive attempts or non-positive base durations return 0.
// When maxDelay is positive, delays are capped at maxDelay.
func NextDelay(attempt int, base time.Duration, maxDelay time.Duration) time.Duration {
	if attempt <= 0 || base <= 0 {
		return 0
	}
	if maxDelay > 0 && base >= maxDelay {
		return maxDelay
	}
	delay := base
	for i := 1; i < attempt; i++ {
		if maxDelay > 0 {
			if delay > maxDelay-delay {
				return maxDelay
			}
		} else if delay > time.Duration(math.MaxInt64)-delay {
			return time.Duration(math.MaxInt64)
		}
		delay += delay
	}
	return delay
}
