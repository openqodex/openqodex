"""Sliding window rate-limit check."""


# Inclusive cutoff: retains timestamps >= now - window_seconds and mutates the list in place.
def allow_request(
    timestamps: list[float],
    now: float,
    window_seconds: float,
    limit: int,
) -> bool:
    if window_seconds <= 0:
        raise ValueError("window_seconds must be positive")
    if limit < 1:
        raise ValueError("limit must be at least 1")
    cutoff = now - window_seconds
    timestamps[:] = [ts for ts in timestamps if ts >= cutoff]
    if len(timestamps) >= limit:
        return False
    timestamps.append(now)
    return True
