"""The address the VMs of apps send their OpenTelemetry traces to (/v1/otlp/v1/traces).

It is open to everyone, as a VM has no account: a token says whose VM it is. So this looks at it as a stranger does, and,
where a target gives a VM to send as (meta.app_trace_vm_file: its app, its id and its token), as that VM. An installation without a store for the
logs and metrics of apps has no such address.
"""
import gzip
import json
import os
import time
import urllib.error
import urllib.request
import uuid

from checks_apps import _until, apps_on
from checks_apps_observe import STORED_S
from checks_telemetry import NoStore, _telemetry, passes_without_store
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


def _body(spans):
    return json.dumps({"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}).encode()


def _batch(n):
    now = time.time_ns()
    return _body([{"traceId": uuid.uuid4().hex, "spanId": f"{i + 1:016x}", "name": "GET /giga", "kind": 2, "startTimeUnixNano": str(now - 10**6), "endTimeUnixNano": str(now)} for i in range(n)])


def _vm(ctx):
    """The VM this target lets the check send as: {app, vm, token}."""
    p = os.path.expanduser(ctx.t.meta.get("app_trace_vm_file") or "")
    return json.load(open(p)) if p and os.path.exists(p) else None


def _needs_address(ctx):
    """NoStore where nothing keeps traces, and Fail where something does and the address is gone."""
    code, _, b = _send(ctx, _batch(1))
    if code == 404:
        if _telemetry(ctx)["on"]:  # Skip where the target does not say
            raise Fail(f"there is a telemetry store, and POST {PATH} -> HTTP 404: {b[:160]}")
        raise NoStore("this installation has no store for the traces of apps (404, as it should be)")


@check("apps.traces_strangers", "lifecycle", kind="correctness", cost="light")
@passes_without_store
def traces_strangers(ctx):
    """Nobody but an app's VM can send traces: no token, a made-up one and one with a false signature are refused, in the format of the batch."""
    _needs_address(ctx)
    for token in (None, "pttr_x", f"pttr_avm_{'0' * 26}_{'0' * 64}"):
        for kind in FORMATS:
            code, answered, b = _send(ctx, _batch(1), token, content_type=kind)
            if code != 401 or answered != kind:
                raise Fail(f"a batch as {kind} with the token {str(token)[:12]}: HTTP {code} as {answered}, want 401 as it was sent: {b[:120]}")
    return "6 batches of strangers were refused"


@check("apps.traces_ingest", "lifecycle", kind="correctness", cost="light", serial=True)
@passes_without_store
def traces_ingest(ctx):
    """A trace an app's VM sends is read back through the API as it was sent, and a broken batch or a bomb is refused at once."""
    _needs_address(ctx)
    vm = _vm(ctx)
    if not vm:
        raise Skip("this target gives no VM to send as (meta.app_trace_vm_file), so no trace was sent or read back")
    trace, now = uuid.uuid4().hex, time.time_ns()
    spans = [{"traceId": trace, "spanId": f"{i + 1:016x}", "parentSpanId": f"{1:016x}" if i else "", "name": f"step {i}" if i else "GET", "kind": 3 if i else 2, "startTimeUnixNano": str(now - 10**9 + i * 10**6),
              "endTimeUnixNano": str(now), "attributes": [] if i else [{"key": "http.route", "value": {"stringValue": "/giga/:id"}}, {"key": "http.request.method", "value": {"stringValue": "GET"}}]} for i in range(100)]
    with apps_on(ctx) as apps:
        t0 = time.monotonic()
        code, _, b = _send(ctx, gzip.compress(_body(spans)), vm["token"], content_encoding="gzip")
        ctx.metric("trace_batch_ms", round(1000 * (time.monotonic() - t0)))
        if code != 200 or json.loads(b) != {}:
            raise Fail(f"100 spans of an app's VM -> HTTP {code}: {b[:200]}, want all of them taken")

        def read():
            code, b, _ = ctx.req("GET", f"/v1/apps/{vm['app']}/traces/{trace}", retry_503=False)
            if code not in (200, 404):
                raise Fail(f"GET the trace that was sent -> HTTP {code}: {str(b)[:200]}")
            return b if code == 200 else None
        _until(f"trace {trace}", read, STORED_S, 1)
        ctx.metric("trace_readable_s", round(time.monotonic() - t0, 1))
        got = read()
        same = [(s["id"], s["name"], s["entry"], s["vm"]) for s in got["spans"]] == [(s["spanId"], s["name"], not i, vm["vm"]) for i, s in enumerate(spans)]
        if not same or got["partial"] or got["truncated"]:
            raise Fail(f"the trace that was sent, read back: {len(got['spans'])} of 100 spans, partial {got['partial']}, truncated {got['truncated']}: {str(got['spans'][:2])[:300]}")
        rows = [r for r in apps.call("GET", f"/{vm['app']}/traces")["traces"] if r["id"] == trace]
        if len(rows) != 1 or (rows[0]["route"], rows[0]["spans"], rows[0]["vm"]) != ("GET /giga/:id", 100, vm["vm"]):
            raise Fail(f"the request that was sent, in the list: {str(rows)[:300]}")
        for what, body, want in (("no JSON", b"{", 400), ("32 MiB in 32 KiB", gzip.compress(bytes(32 << 20)), 413)):
            code, _, b = _send(ctx, body, vm["token"], **({"content_encoding": "gzip"} if want == 413 else {}))
            if code != want:
                raise Fail(f"a batch that is {what} -> HTTP {code}: {b[:200]}, want {want}")
    return "a VM's trace of 100 spans was read back whole; a broken batch and a bomb were refused"
