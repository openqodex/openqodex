"""Request configuration helpers for the sync client."""

from dataclasses import dataclass
from typing import Callable


@dataclass(frozen=True)
class RequestSpec:
    url: str
    headers: dict[str, str]
    payload: dict[str, str]
    timeout: float


def send_request(
    url: str,
    payload: dict[str, str],
    dispatch: Callable[[RequestSpec], dict[str, object]],
    timeout: float | None = None,
    headers: dict[str, str] | None = None,
) -> dict[str, object]:
    """Build a request spec and send it through the given transport callable.

    If timeout is omitted, requests wait up to 30 seconds before timing out.
    Custom headers are merged over the default JSON content type.
    """
    if not url.startswith("https://"):
        raise ValueError("url must use https://")
    merged_headers: dict[str, str] = {
        "Accept": "application/json",
        "Content-Type": "application/json",
    }
    if headers:
        merged_headers.update(headers)
    cleaned_payload = {k: v for k, v in payload.items() if v != ""}
    effective_timeout = 30.0 if timeout is None else timeout
    if effective_timeout <= 0:
        raise ValueError("timeout must be positive")
    spec = RequestSpec(
        url=url,
        headers=merged_headers,
        payload=cleaned_payload,
        timeout=effective_timeout,
    )
    return dispatch(spec)
