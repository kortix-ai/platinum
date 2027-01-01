"""The repo's Python SDK against a live API: what the clients of runners as compute and sandbox
hard lifetimes send, and what they refuse before sending."""
from __future__ import annotations

import os
import sys
import time
from datetime import datetime

from core import Fail, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))


def _epoch(ts):
    """An RFC 3339 expires_at as epoch seconds, or None."""
    if not isinstance(ts, str) or not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


@check("clients.sdk_sandbox_ttl", "lifecycle", kind="correctness", cost="light")
def clients_sdk_sandbox_ttl(ctx):
    """sandboxes.update(id, ttl_seconds=N) in the Python SDK sends PATCH ttl_seconds and the API's
    answer carries expires_at about N seconds from now; a second update moves it, and GET shows the
    same deadline. A lifetime under 60 s and a cache tag the API cannot hold ("node:20") are refused
    by the SDK before any request."""
    from platinum import Platinum

    pt = Platinum(token=ctx.t.key, api_url=ctx.t.api)
    sid, _ = ctx.create(wait=False)

    def set_ttl(ttl):
        sent = time.time()
        try:
            r = pt.sandboxes.update(sid, ttl_seconds=ttl)
        except TypeError as e:
            raise Fail(f"the SDK's sandboxes.update takes no ttl_seconds: {e}")
        at = _epoch(r.get("expires_at") if isinstance(r, dict) else None)
        if at is None:
            raise Fail(f"PATCH ttl_seconds={ttl}: no expires_at in the answer: {str(r)[:200]}")
        off = at - sent
        if abs(off - ttl) > 120:
            raise Fail(f"PATCH ttl_seconds={ttl}: expires_at is {off:.0f} s from the call, wanted about {ttl}")
        return at

    first = set_ttl(900)
    second = set_ttl(1800)
    if not 780 <= second - first <= 1020:
        raise Fail(f"a second update moved the deadline by {second - first:.0f} s, wanted about 900")
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code != 200 or not isinstance(b, dict) or _epoch(b.get("expires_at")) is None:
        raise Fail(f"GET {sid} -> {code}: no expires_at: {str(b)[:200]}")
    if abs(_epoch(b["expires_at"]) - second) > 1:
        raise Fail(f"GET shows expires_at {b['expires_at']}, the last PATCH answered another deadline")
    ctx.metric("ttl_update_offset_s", round(second - first))

    for what, call in (("ttl_seconds=59", lambda: pt.sandboxes.update(sid, ttl_seconds=59)),
                       ("caches.delete('node:20')", lambda: pt.runners.caches.delete("node:20"))):
        try:
            call()
        except ValueError:
            continue
        except AttributeError as e:
            raise Fail(f"{what}: the SDK has no such call: {e}")
        except Exception as e:  # noqa: BLE001 — the API answered: the SDK sent it
            raise Fail(f"{what} reached the API instead of being refused by the SDK: {str(e)[:160]}")
        raise Fail(f"{what} was accepted")
