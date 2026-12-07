"""Sliding window rate-limit check."""


# Pure check: never mutates timestamps and excludes entries at exactly now - window_seconds.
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
