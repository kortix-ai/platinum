"""The address the VMs of apps send their OpenTelemetry traces to (/v1/otlp/v1/traces).

It is open to everyone, as a VM has no account: a token says whose VM it is. So this looks at it as a stranger does, and,
as the VM of an app of its own, from inside it. A target without hosts can give a VM to send as instead (meta.app_trace_vm_file:
its app, its id and its token). An installation without a store for the logs and metrics of apps has no such address.
"""
import gzip
import json
import os
import time
import urllib.error
import urllib.request
import uuid

from checks_apps import IMAGE, _until, apps_on
from checks_apps_observe import STORED_S, _write_url, send_from_vm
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


def _body(spans):
    return json.dumps({"resourceSpans": [{"scopeSpans": [{"spans": spans}]}]}).encode()


def _batch(n):
    now = time.time_ns()
    return _body([{"traceId": uuid.uuid4().hex, "spanId": f"{i + 1:016x}", "name": "GET /giga", "kind": 2, "startTimeUnixNano": str(now - 10**6), "endTimeUnixNano": str(now)} for i in range(n)])


class Sender:
    """An app's VM: `app` and `vm`, and send(). It is one that the target gives, or one of the check's own, which is sent from inside."""

    def __init__(self, ctx, apps):
        self.ctx, self.apps, self.token = ctx, apps, None
        p = os.path.expanduser(ctx.t.meta.get("app_trace_vm_file") or "")
        if p and os.path.exists(p):
            given = json.load(open(p))
            self.app, self.vm, self.token = given["app"], given["vm"], given["token"]
            return
        if _write_url(ctx):
            raise Skip("this target has no hosts and gives no VM to send as (meta.app_trace_vm_file), so no trace was sent or read back")
        made = apps.create({"kind": "image", "image": IMAGE})
        apps.live(made["id"], made["deployment"]["id"])
        self.app = made["id"]
        self.vm = apps.call("GET", f"/{self.app}")["currentSandboxId"]

    def send(self, body, encoding="", wrong=False):
        """(status, answer, seconds) of one batch, sent as this VM or with a token whose last digit is another."""
        if not self.token:
            return send_from_vm(self.apps, self.app, self.vm, body, encoding, wrong)
        token = self.token[:-1] + ("1" if self.token[-1] == "0" else "0") if wrong else self.token
        t0 = time.monotonic()
        code, _, b = _send(self.ctx, body, token, **({"content_encoding": encoding} if encoding else {}))
        return code, b.decode("utf-8", "replace").replace(self.token, "pttr_..."), time.monotonic() - t0


def _needs_address(ctx):
    """Skip where nothing keeps traces, and not where something does and the address is gone."""
    code, _, b = _send(ctx, _batch(1))
    if code == 404:
        if _telemetry(ctx)["on"]:  # Skip where the target does not say
            raise Fail(f"there is a telemetry store, and POST {PATH} -> HTTP 404: {b[:160]}")
        raise Skip("this installation has no store for the traces of apps (404, as it should be)")


@check("apps.traces_strangers", "lifecycle", kind="correctness", cost="light")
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
def traces_ingest(ctx):
    """A trace an app's VM sends is read back through the API as it was sent; a wrong token, a broken batch and a bomb are refused at once."""
    _needs_address(ctx)
    trace, now = uuid.uuid4().hex, time.time_ns()
    spans = [{"traceId": trace, "spanId": f"{i + 1:016x}", "parentSpanId": f"{1:016x}" if i else "", "name": f"step {i}" if i else "GET", "kind": 3 if i else 2, "startTimeUnixNano": str(now - 10**9 + i * 10**6),
              "endTimeUnixNano": str(now), "attributes": [] if i else [{"key": "http.route", "value": {"stringValue": "/giga/:id"}}, {"key": "http.request.method", "value": {"stringValue": "GET"}}]} for i in range(100)]
    with apps_on(ctx) as apps:
        of = Sender(ctx, apps)
        # Before the trace that is taken: once that one is read, this one would be there too.
        stranger = uuid.uuid4().hex
        code, b, _ = of.send(_body([{**s, "traceId": stranger} for s in spans[:1]]), wrong=True)
        if code != 401:
            raise Fail(f"a span with the VM's token but for its last digit -> HTTP {code}: {b[:200]}, want 401")
        t0 = time.monotonic()
        code, b, took = of.send(gzip.compress(_body(spans)), "gzip")
        ctx.metric("trace_batch_ms", round(1000 * took))
        if code != 200 or json.loads(b) != {}:
            raise Fail(f"100 spans of an app's VM -> HTTP {code}: {b[:200]}, want all of them taken")

        def read(which=trace):
            code, b, _ = ctx.req("GET", f"/v1/apps/{of.app}/traces/{which}", retry_503=False)
            if code not in (200, 404):
                raise Fail(f"GET the trace that was sent -> HTTP {code}: {str(b)[:200]}")
            return b if code == 200 else None
        _until(f"trace {trace}", read, STORED_S, 1)
        ctx.metric("trace_readable_s", round(time.monotonic() - t0, 1))
        got = read()
        same = [(s["id"], s["name"], s["entry"], s["vm"]) for s in got["spans"]] == [(s["spanId"], s["name"], not i, of.vm) for i, s in enumerate(spans)]
        if not same or got["partial"] or got["truncated"]:
            raise Fail(f"the trace that was sent, read back: {len(got['spans'])} of 100 spans, partial {got['partial']}, truncated {got['truncated']}: {str(got['spans'][:2])[:300]}")
        rows = [r for r in apps.call("GET", f"/{of.app}/traces")["traces"] if r["id"] in (trace, stranger)]
        if len(rows) != 1 or (rows[0]["id"], rows[0]["route"], rows[0]["spans"], rows[0]["vm"]) != (trace, "GET /giga/:id", 100, of.vm):
            raise Fail(f"the request that was sent, in the list: {str(rows)[:300]}")
        if read(stranger):
            raise Fail("the span that was refused for its token is kept")
        for what, body, encoding, want in (("no JSON", b"{", "", 400), ("32 MiB in 32 KiB", gzip.compress(bytes(32 << 20)), "gzip", 413)):
            code, b, _ = of.send(body, encoding)
            if code != want:
                raise Fail(f"a batch that is {what} -> HTTP {code}: {b[:200]}, want {want}")
    return "a VM's trace of 100 spans was read back whole; a wrong token, a broken batch and a bomb were refused"
