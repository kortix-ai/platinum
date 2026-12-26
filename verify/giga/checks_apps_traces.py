"""The address the VMs of apps send their OpenTelemetry traces to (/v1/otlp/v1/traces).

It is open to everyone, as a VM has no account: a token says whose VM it is. So this looks at it as a stranger does, and,
where a target gives the token of a VM (meta.app_trace_token_file), as that VM. An installation without a store for the
logs and metrics of apps has no such address.
"""
import gzip
import json
import os
import time
import urllib.error
import urllib.request
import uuid

from checks_apps import apps_on
from checks_telemetry import _telemetry
from core import Fail, Skip, check

PATH = "/v1/otlp/v1/traces"
FORMATS = ("application/json", "application/x-protobuf")


def _send(ctx, body, token=None, **headers):
    """(status, content type, answer) of one batch, sent as an SDK sends it."""
    r = urllib.request.Request(ctx.t.api + PATH, data=body, method="POST", headers={"content-type": FORMATS[0], **{k.replace("_", "-"): v for k, v in headers.items()}})
    if token:
        r.add_header("x-platinum-trace-token", token)
    try:
        with urllib.request.urlopen(r, timeout=20) as a:
            return a.status, a.headers.get("content-type"), a.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("content-type"), e.read()


def _batch(n):
    now = time.time_ns()
    return json.dumps({"resourceSpans": [{"scopeSpans": [{"spans": [
        {"traceId": uuid.uuid4().hex, "spanId": f"{i + 1:016x}", "name": "GET /giga", "kind": 2, "startTimeUnixNano": str(now - 10**6), "endTimeUnixNano": str(now)} for i in range(n)]}]}]}).encode()


@check("apps.traces_ingest", "lifecycle", kind="correctness", cost="light", serial=True)
def traces_ingest(ctx):
    """Traces are taken from an app's VM and from nobody else, and a batch that is broken or a bomb is refused at once."""
    forged = f"pttr_avm_{'0' * 26}_{'0' * 64}"
    code, _, b = _send(ctx, _batch(1))
    if code == 404:
        if _telemetry(ctx)["on"]:  # Skip where the target does not say
            raise Fail(f"there is a telemetry store, and POST {PATH} -> HTTP 404: {b[:160]}")
        raise Skip("this installation has no store for the traces of apps (404, as it should be)")
    for token in (None, "pttr_x", forged):
        for kind in FORMATS:
            code, answered, b = _send(ctx, _batch(1), token, content_type=kind)
            if code != 401 or answered != kind:
                raise Fail(f"a batch as {kind} with the token {str(token)[:12]}: HTTP {code} as {answered}, want 401 as it was sent: {b[:120]}")
    p = os.path.expanduser(ctx.t.meta.get("app_trace_token_file") or "")
    if not (p and os.path.exists(p)):
        return "strangers are refused; this target gives no VM's token, so no batch was taken"
    token = open(p).read().strip()
    with apps_on(ctx):
        t0 = time.monotonic()
        code, _, b = _send(ctx, gzip.compress(_batch(100)), token, content_encoding="gzip")
        ctx.metric("trace_batch_ms", round(1000 * (time.monotonic() - t0)))
        if code != 200 or json.loads(b) != {}:
            raise Fail(f"100 spans of an app's VM -> HTTP {code}: {b[:200]}, want all of them taken")
        for what, body, want in (("no JSON", b"{", 400), ("32 MiB in 32 KiB", gzip.compress(bytes(32 << 20)), 413)):
            code, _, b = _send(ctx, body, token, **({"content_encoding": "gzip"} if want == 413 else {}))
            if code != want:
                raise Fail(f"a batch that is {what} -> HTTP {code}: {b[:200]}, want {want}")
    return "a VM's batch was taken, and those of strangers, a broken one and a bomb were not"
