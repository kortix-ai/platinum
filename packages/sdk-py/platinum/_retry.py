"""Retries of a request the server refused before doing any work, or told the
client to retry. The server's own signal decides when it gives one (a
``Should-Retry`` header, else ``retryable`` in the body); without it only
answers that cannot have taken effect are retried. Shared by the sync and
async clients; the TS SDK's retry.ts is the same policy."""

from __future__ import annotations

import asyncio
import random
import time
from typing import Any, Optional

import httpx

#: Retries when the client is not told otherwise (so up to 4 attempts).
DEFAULT_RETRIES = 3

_IDEMPOTENT = frozenset({"GET", "HEAD", "OPTIONS", "DELETE"})


class _Runtime:
    """Clock, sleep and randomness, replaceable in tests. Not public API."""
    now = staticmethod(time.monotonic)
    random = staticmethod(random.random)
    sleep = staticmethod(time.sleep)
    asleep = staticmethod(asyncio.sleep)


runtime = _Runtime()


def retries_option(n: Any) -> int:
    """Validates the ``retries`` option."""
    if n is None:
        return DEFAULT_RETRIES
    if isinstance(n, bool) or not isinstance(n, int) or n < 0:
        raise ValueError(f"retries must be a non-negative integer, got {n!r}")
    return n


def note_response(err: BaseException, headers: Any) -> BaseException:
    """Keeps ``Should-Retry`` and ``Retry-After`` from a response on the error it made."""
    sr = (headers.get("should-retry") or "").strip().lower()
    ra = (headers.get("retry-after") or "").strip()
    setattr(err, "_retry_hints", (
        True if sr == "true" else False if sr == "false" else None,
        int(ra) if ra.isdigit() else None,
    ))
    return err


def _field(body: Any, key: str) -> Any:
    return body.get(key) if isinstance(body, dict) else None


def failed_to_connect(err: BaseException) -> bool:
    """A transport failure before the request left: nothing reached the server."""
    return isinstance(err.__cause__, (httpx.ConnectError, httpx.ConnectTimeout))


def told_to_retry(err: BaseException) -> Optional[bool]:
    """What the server said about sending the request again: its ``Should-Retry``
    header, else ``retryable`` in the body; None when it said neither."""
    hint = getattr(err, "_retry_hints", (None, None))[0]
    told = hint if hint is not None else _field(getattr(err, "body", None), "retryable")
    return told if told is True or told is False else None


def should_retry(err: BaseException, method: str) -> bool:
    """Whether a request that failed with ``err`` may be sent again."""
    from . import PlatinumConnectionError, PlatinumError, PlatinumTimeoutError
    if not isinstance(err, PlatinumError):
        return False
    idempotent = method.upper() in _IDEMPOTENT
    if isinstance(err, (PlatinumConnectionError, PlatinumTimeoutError)):
        # A connection that never opened sent nothing: safe on any method.
        return failed_to_connect(err) or idempotent
    if not err.status:
        return False
    # The server says the command ran (exec_reply_cut, True) or may have run
    # (exec_transport, null): sending it again may run it again, whatever else
    # the answer carries. Only an absent field or False leaves the rules below.
    if isinstance(err.body, dict) and "command_ran" in err.body:
        ran = err.body["command_ran"]
        if ran is True or ran is None:
            return False
    told = told_to_retry(err)
    if told is not None:
        return told
    if err.status in (429, 503):
        return True
    if err.status in (502, 504):
        return idempotent
    return False


def delay(err: BaseException, attempt: int) -> float:
    """Seconds before retry number ``attempt + 1``: Retry-After if given, else
    min(0.1 s * 2^attempt, 10 s) scaled by a jitter in [0.5, 1]."""
    ra = getattr(err, "_retry_hints", (None, None))[1]
    if ra is None:
        b = _field(getattr(err, "body", None), "retry_after")
        ra = b if isinstance(b, (int, float)) and not isinstance(b, bool) and b >= 0 else None
    if ra is not None:
        return float(ra)
    return float(min(0.1 * 2 ** attempt, 10.0) * (0.5 + runtime.random() / 2))


def resendable(content: Any, files: Any) -> bool:
    """A body that can be sent again: bytes, text, JSON or form fields, not a
    one-shot stream, iterator or open file."""
    if files:
        return False
    return content is None or isinstance(content, (bytes, bytearray, memoryview, str))


def budget(timeout: Optional[float], client_timeout: Any) -> float:
    """The request's timeout in seconds, the bound on its retries' waits."""
    t = timeout if timeout is not None else client_timeout
    if isinstance(t, httpx.Timeout):
        t = t.read if t.read is not None else None
    return float(t) if isinstance(t, (int, float)) and t > 0 else 60.0
