"""What an app's saved logs, traces and metrics answer (/v1/apps/:id/logs/search and the routes beside it).

They are kept in a store of their own that an installation may not have. Where there is none, every one of these
routes says so (404 telemetry_off), /v1/auth/me does not name the feature, and there is nothing more to check: Skip.

What is kept is what an app that runs there did. A target without hosts can give the store's write address instead
(meta.telemetry_write_url_file): then these checks put the rows in themselves, as the process that ships them does,
for an app that never ran. That leaves the reading of a VM's log unchecked, and they say so in their result.
"""
import base64
import json
import os
import re
import time
import urllib.request
import uuid
from datetime import datetime, timezone
from urllib.parse import unquote, urlencode, urlsplit

from checks_apps import IMAGE, _name, _until, apps_on
from core import Fail, Skip, check

STORED_S = 90  # a line is read from its VM, stored, and found
ROWS = "this check put the rows into the store itself; what writes them did not run"


def _write_url(ctx):
    p = os.path.expanduser(ctx.t.meta.get("telemetry_write_url_file") or "")
    return open(p).read().strip() if p and os.path.exists(p) else None


def _store(ctx, table, rows):
    """Insert as the shipping process does: with its login, which may write and not read."""
    u = urlsplit(_write_url(ctx))
    q = urlencode({"database": u.path.strip("/"), "date_time_input_format": "best_effort", "query": f"INSERT INTO {table} FORMAT JSONEachRow"})
    r = urllib.request.Request(f"{u.scheme}://{u.hostname}:{u.port or 443}/?{q}", data="\n".join(json.dumps(x) for x in rows).encode(), method="POST")
    r.add_header("Authorization", "Basic " + base64.b64encode(f"{unquote(u.username)}:{unquote(u.password)}".encode()).decode())
    urllib.request.urlopen(r, timeout=30).read()


def _iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="milliseconds")


def _needs_store(ctx, apps, path):
    """An app with nothing deployed, and Skip where this installation keeps nothing of it."""
    a = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
    apps.made.append(a["id"])
    code, b, _ = ctx.req("GET", f"/v1/apps/{a['id']}/{path}", retry_503=False)
    said = (ctx.req("GET", "/v1/auth/me", retry_503=False)[1].get("features") or {}).get("appsTelemetry") is True
    if code == 404 and (b or {}).get("code") == "telemetry_off":
        if said:
            raise Fail(f"/v1/auth/me says appsTelemetry, and GET {path} answers telemetry_off")
        raise Skip("this installation has no store for logs and metrics of apps (404 telemetry_off, as it should be)")
    if code != 200 or not said:
        raise Fail(f"GET {path} of a new app -> HTTP {code}, appsTelemetry={said}: {str(b)[:200]}")
    return a, b


class Printing:
    """An app that prints a line of its own for each word it is told. `app` has its id, `vm` the VM it runs in."""

    def __init__(self, ctx, apps, empty):
        self.ctx, self.apps, self.direct, self.n = ctx, apps, bool(_write_url(ctx)), 0
        if self.direct:
            self.app, self.vm = empty, f"sbx_giga{uuid.uuid4().hex[:16]}"
            self.org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
        else:
            self.app = apps.create({"kind": "image", "image": IMAGE})
            apps.live(self.app["id"], self.app["deployment"]["id"])
            self.vm = apps.call("GET", f"/{self.app['id']}")["currentSandboxId"]

    def say(self, word):
        if not self.direct:
            self.apps.visit(self.app, f"/{word}")  # the image prints each request, and an error for a file it has not got
            return
        self.n += 100
        line = {"org_id": self.org, "app_id": self.app["id"], "ts": _iso(time.time()), "sandbox_id": self.vm, "boot": "b1", "pos": self.n, "release": 1, "line": f"GET /{word} 404"}
        _store(self.ctx, "app_logs", [line])
        _store(self.ctx, "app_logs", [line | {"ts": _iso(time.time() + 0.5)}])  # a second reader took the same line

    def redeploy(self):
        """Release 2 is live and the first VM is gone."""
        if self.direct:
            return
        again = self.apps.call("POST", f"/{self.app['id']}/deploy", {"source": {"kind": "image", "image": "nginx:1.26-alpine"}})
        self.apps.live(self.app["id"], again["deployment"]["id"])
        _until("the first VM to be deleted", lambda: self.ctx.req("GET", f"/v1/sandboxes/{self.vm}", retry_503=False)[0] == 404, 180, 3)

    @property
    def how(self):
        return ROWS if self.direct else "lines came from the app's own VM"


SPANS = "spans were put into the store by this check; no app sent them"

# In an app's VM: send the batch in $3... (base64), with what the platform gave the app to send with. $1 wrong: with the
# last digit of its token changed. $2 gzip: say that the batch is that. The token is named to no one but the address.
SEND = r"""
[ -n "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" ] || { echo none; exit 0; }
H="$OTEL_EXPORTER_OTLP_TRACES_HEADERS" T="${OTEL_EXPORTER_OTLP_TRACES_HEADERS#*=}" WHO="$1" AS="$2"; shift 2
[ "$WHO" != wrong ] || case "$T" in *0) T="${T%?}1" ;; *) T="${T%?}0" ;; esac
printf %s "$@" | base64 -d | curl -sS -m 20 -w ' %{http_code} %{time_total}' -H 'content-type: application/json' ${AS:+-H "content-encoding: $AS"} -H "${H%%=*}: $T" --data-binary @- "$OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
"""


def send_from_vm(apps, app, vm, body, encoding="", wrong=False):
    """(status, answer, seconds) of a batch sent from inside an app's VM, as the app or with a wrong token. Skip where the VM is given nowhere to send."""
    data = base64.b64encode(body).decode()
    words = [data[i:i + 4096] for i in range(0, len(data), 4096)]  # the longest word that exec takes
    r = apps.call("POST", f"/{app}/vms/{vm}/exec", {"cmd": ["sh", "-c", SEND, "sh", "wrong" if wrong else "own", encoding, *words], "timeout_ms": 30_000})
    out = re.sub(r"pttr_\w+", "pttr_...", r["stdout"])
    if out.strip() == "none":
        raise Skip("this installation gives its apps nowhere to send traces yet")
    if r["exit_code"] != 0 or not re.search(r" \d{3} [\d.]+$", out):
        raise Fail(f"a batch sent from an app's VM: exit {r['exit_code']}: " + re.sub(r"pttr_\w+", "pttr_...", f"{out} {r['stderr']}")[:300])
    answer, code, took = out.rsplit(" ", 2)
    return int(code), answer, float(took)


class Tracing:
    """An app that tells of the requests it serves. `app` has its id, `vm` the VM it runs in."""

    def __init__(self, ctx, apps, empty):
        self.ctx, self.apps, self.direct = ctx, apps, bool(_write_url(ctx))
        if self.direct:
            self.app, self.vm = empty, f"sbx_giga{uuid.uuid4().hex[:16]}"
            self.org = ctx.req("GET", "/v1/auth/me", retry_503=False)[1]["orgId"]
            return
        self.app = apps.create({"kind": "image", "image": IMAGE})
        apps.live(self.app["id"], self.app["deployment"]["id"])
        self.vm = apps.call("GET", f"/{self.app['id']}")["currentSandboxId"]

    def request(self):
        """A request that took a second and was answered 503, with one step inside it. Its trace's id."""
        trace, t0 = uuid.uuid4().hex, time.time() - 1
        spans = [("GET /giga/:id", 2, {"http.route": "/giga/:id", "http.request.method": "GET", "http.response.status_code": "503"}), ("SELECT giga", 3, {"db.system": "giga"})]
        (self._put if self.direct else self._send)(trace, t0, spans)
        return trace

    def _put(self, trace, t0, spans):
        rows = [{"org_id": self.org, "app_id": self.app["id"], "received": _iso(time.time()), "started": _iso(t0 + i / 1000), "trace_id": trace, "span_id": f"{i + 1:016x}",
                 "parent_id": f"{1:016x}" if i else "", "entry": not i, "name": name, "kind": {2: "server", 3: "client"}[kind], "duration_us": 10**6 - i * 2000, "error": not i,
                 "route": "" if i else name, "status": 0 if i else 503, "sandbox_id": self.vm, "release": 1, "attributes": attributes} for i, (name, kind, attributes) in enumerate(spans)]
        _store(self.ctx, "app_spans", rows)
        _store(self.ctx, "app_spans", rows)  # an SDK that got no answer sends them again

    def _send(self, trace, t0, spans):
        """From inside the VM (send_from_vm)."""
        ns = int(t0 * 1000) * 10**6
        batch = {"resourceSpans": [{"scopeSpans": [{"spans": [
            {"traceId": trace, "spanId": f"{i + 1:016x}", "parentSpanId": f"{1:016x}" if i else "", "name": name, "kind": kind, "startTimeUnixNano": str(ns + i * 10**6),
             "endTimeUnixNano": str(ns + 10**9 - i * 10**6), "attributes": [{"key": k, "value": {"stringValue": v}} for k, v in attributes.items()]}
            for i, (name, kind, attributes) in enumerate(spans)]}]}]}
        code, answer, _ = send_from_vm(self.apps, self.app["id"], self.vm, json.dumps(batch).encode())
        if code != 200 or "rejected" in answer:
            raise Fail(f"a trace sent from an app's VM -> HTTP {code}: {answer[:300]}")

    @property
    def how(self):
        return SPANS if self.direct else "spans came from the app's own VM"


@check("apps.traces_list", "lifecycle", kind="correctness", cost="light", serial=True)
def traces_list(ctx):
    """A request an app's own spans tell of is in the list of its traces, by its route, and gone from it with another filter."""
    with apps_on(ctx) as apps:
        empty, b = _needs_store(ctx, apps, "traces")
        if b["traces"] or b["older"] or b["routes"]:
            raise Fail(f"an app that never ran has traces: {str(b)[:200]}")
        code, b, _ = ctx.req("GET", f"/v1/apps/{empty['id']}/traces?min_msec=5", retry_503=False)
        if code != 400:
            raise Fail(f"an unknown parameter -> HTTP {code}: {str(b)[:160]}")
        p = Tracing(ctx, apps, empty)
        trace = p.request()

        def found(query=""):
            return apps.call("GET", f"/{p.app['id']}/traces?{query}")["traces"]
        t0 = time.monotonic()
        _until(f"trace {trace}", found, STORED_S, 1)
        ctx.metric("apps_trace_found_s", round(time.monotonic() - t0, 1))
        want = {"id": trace, "span": f"{1:016x}", "route": "GET /giga/:id", "status": 503, "error": True, "spans": 2, "vm": p.vm, "release": 1, "partial": False, "incomplete": False}
        if not p.direct and not apps.call("GET", f"/{p.app['id']}/traces")["sends"]:
            raise Fail("the app sent a trace, and its list says that it cannot")
        rows = found("route=GET%20/giga/:id&errors=true&min_ms=500&sort=slow")
        if len(rows) != 1 or any(rows[0][k] != v for k, v in want.items()):
            raise Fail(f"the request that was sent: {str(rows)[:300]}, not {want}")
        if found("min_ms=5000") or found("route=GET%20/other"):
            raise Fail("requests were found that do not match what was asked")
        return p.how


@check("apps.traces_read", "lifecycle", kind="correctness", cost="light", serial=True)
def traces_read(ctx):
    """One trace of an app gives each of its spans once, under the one that called it; an id the app does not have is 404."""
    with apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "traces")
        p = Tracing(ctx, apps, empty)
        trace = p.request()
        path = f"/v1/apps/{p.app['id']}/traces/"

        def read():
            code, b, _ = ctx.req("GET", f"{path}{trace}?span={1:016x}", retry_503=False)
            if code not in (200, 404) or (code == 404 and b.get("code") != "trace_not_found"):
                raise Fail(f"GET of one trace -> HTTP {code}: {str(b)[:200]}")
            return b if code == 200 and len(b["spans"]) >= 2 else None
        b = _until(f"trace {trace}", read, STORED_S, 1)
        got = [(s["name"], s["kind"], s["parent"], s["entry"], s["vm"]) for s in b["spans"]]
        want = [("GET /giga/:id", "server", None, True, p.vm), ("SELECT giga", "client", b["spans"][0]["id"], False, p.vm)]
        if got != want or b["partial"] or b["truncated"] or b["spans"][1]["attributes"].get("db.system") != "giga":
            raise Fail(f"the trace that was sent: {str(b)[:400]}, not {want}")
        other = apps.call("POST", "", {"slug": _name(ctx), "port": 80})
        apps.made.append(other["id"])
        for of, ask in ((p.app["id"], uuid.uuid4().hex), (other["id"], trace)):
            code, b, _ = ctx.req("GET", f"/v1/apps/{of}/traces/{ask}", retry_503=False)
            if code != 404 or b.get("code") != "trace_not_found":
                raise Fail(f"a trace the app does not have -> HTTP {code}: {str(b)[:200]}")
        return p.how


@check("apps.logs_search", "lifecycle", kind="correctness", cost="light", serial=True)
def logs_search(ctx):
    """A line an app printed is found by its text once its VM is gone, and only by what it says."""
    with apps_on(ctx) as apps:
        empty, b = _needs_store(ctx, apps, "logs/search")
        if b["lines"]:
            raise Fail("an app that never ran has lines")
        p = Printing(ctx, apps, empty)
        word = f"giga-{uuid.uuid4().hex[:12]}"

        def found(query):
            return apps.call("GET", f"/{p.app['id']}/logs/search?{query}")["lines"]
        t0 = time.monotonic()
        p.say(word)
        _until(f"a line with {word}", lambda: found(f"q={word}"), STORED_S, 2)
        ctx.metric("apps_log_line_found_s", round(time.monotonic() - t0, 1))
        p.redeploy()
        lines = found(f"q={word}&vm={p.vm}&release=1")
        if not lines or any(word not in l["text"] or l["vm"] != p.vm or l["release"] != 1 for l in lines):
            raise Fail(f"the line of a VM that is gone: {str(lines)[:300]}")
        if p.direct and len(lines) != 1:
            raise Fail(f"a line that was stored twice is shown {len(lines)} times")
        if found(f"q={word}-not") or found(f"q={word}&release=2"):
            raise Fail("lines were found that do not match what was asked")
        code, b, _ = ctx.req("GET", f"/v1/apps/{p.app['id']}/logs/search?levl=error", retry_503=False)
        if code != 400:
            raise Fail(f"an unknown parameter -> HTTP {code}: {str(b)[:160]}")
        return p.how


@check("apps.logs_tail", "lifecycle", kind="correctness", cost="light", serial=True)
def logs_tail(ctx):
    """A live view gives a line an app prints within seconds, once, and never one from before it began."""
    with apps_on(ctx) as apps:
        p = Printing(ctx, apps, _needs_store(ctx, apps, "logs/search")[0])
        before, word = (f"giga-{uuid.uuid4().hex[:12]}" for _ in range(2))
        search = f"/{p.app['id']}/logs/search"
        p.say(before)
        _until(f"a line with {before}", lambda: apps.call("GET", f"{search}?q={before}")["lines"], STORED_S, 2)
        tail, got = apps.call("GET", search)["tail"], []

        def news():
            nonlocal tail
            r = apps.call("GET", f"{search}?tail={tail}")
            tail = r["tail"]
            got.extend(r["lines"])
            return any(word in l["text"] for l in got)
        t0 = time.monotonic()
        p.say(word)
        _until(f"{word} to come in", news, STORED_S, 1)
        ctx.metric("apps_log_line_live_s", round(time.monotonic() - t0, 1))
        for _ in range(6):  # what it looks at again must not come again
            time.sleep(2)
            news()
        ids = [l["id"] for l in got]
        if len(ids) != len(set(ids)):
            raise Fail(f"{len(ids) - len(set(ids))} of {len(ids)} lines came twice")
        if any(before in l["text"] for l in got):
            raise Fail("a line from before the view began came in")
        return p.how


@check("apps.logs_summary", "lifecycle", kind="correctness", cost="light", serial=True)
def logs_summary(ctx):
    """Lines are counted as often as the search finds them, at their level, with the VM that printed them."""
    with apps_on(ctx) as apps:
        empty, b = _needs_store(ctx, apps, "logs/summary")
        if b["total"] or b["vms"] or not b["buckets"]:
            raise Fail(f"an app that never ran has counts: {str(b)[:200]}")
        p = Printing(ctx, apps, empty)
        words = [f"giga-{uuid.uuid4().hex[:12]}" for _ in range(3)]
        for w in words:
            p.say(w)

        def both(query):
            """What the search finds and what is counted, of a time that is over."""
            q = f"until={_iso(time.time()).replace('+', '%2B')}&{query}"
            return apps.call("GET", f"/{p.app['id']}/logs/search?limit=1000&{q}")["lines"], apps.call("GET", f"/{p.app['id']}/logs/summary?{q}")
        for w in words:
            _until(f"a line with {w}", lambda: both(f"q={w}")[0], STORED_S, 2)
        time.sleep(5)  # nothing of them is still on its way
        for query in ("", f"q={words[0]}", f"vm={p.vm}", "level=error", "release=2"):
            lines, s = both(query)
            by_level = {n: sum(b[n] for b in s["buckets"]) for n in ("info", "warn", "error")}
            want = {n: sum(1 for l in lines if l["level"] == n) for n in by_level}
            if s["total"] != len(lines) or by_level != want:
                raise Fail(f"with {query or 'no filter'}: {len(lines)} lines {want}, counted {s['total']} {by_level}")
        if [v["id"] for v in both("")[1]["vms"]] != [p.vm]:
            raise Fail(f"the VMs that printed: {both('')[1]['vms']}, want {p.vm}")
        return p.how


@check("apps.requests_metrics", "lifecycle", kind="correctness", cost="light", serial=True)
def requests_metrics(ctx):
    """Known visits to an app give known numbers: how many, how many failed, how long they waited, and when it was deployed."""
    with apps_on(ctx) as apps:
        empty, b = _needs_store(ctx, apps, "requests")
        if b["total"]["requests"] or len(b["points"]) != 60 or b["releases"]:
            raise Fail(f"an app that never ran has requests: {str(b)[:200]}")
        p = Printing(ctx, apps, empty)
        if p.direct:
            row = {"org_id": p.org, "app_id": p.app["id"], "minute": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:00"), "writer": uuid.uuid4().hex, "flush": 1, "release": 1, "sandbox_id": p.vm}
            rows = [row | {"row": 0, "status": 200, "requests": 5, "bytes_out": 500, "bucket": [20], "bucket_count": [5]}, row | {"row": 1, "status": 404, "requests": 3, "bucket": [20], "bucket_count": [3]}]
            for _ in range(2):  # an insert whose answer was lost is sent again
                _store(ctx, "app_requests", rows)
        else:
            for path, want, n in (("/", 200, 5), ("/not-here", 404, 3)):
                for _ in range(n):
                    if apps.visit(p.app, path)[0] != want:
                        raise Fail(f"GET {path} of the app did not answer {want}")

        def read():
            r = apps.call("GET", f"/{p.app['id']}/requests?range=1h")
            return r if r["total"]["requests"] >= 8 else None
        r = _until("8 visits to be counted", read, STORED_S, 3)
        got = {k: sum(x[k] for x in r["points"]) for k in ("requests", "s2", "s4", "s5", "no_answer")}
        if got != {"requests": 8, "s2": 5, "s4": 3, "s5": 0, "no_answer": 0} or r["total"]["errors"]:
            raise Fail(f"5 visits answered 200 and 3 answered 404 were counted as {got}, {r['total']['errors']} errors")
        if not r["total"]["p95_ms"] or not sum(x["bytes_out"] for x in r["points"]):
            raise Fail(f"no latency or no bytes: {r['total']}")
        if not p.direct and [x["number"] for x in r["releases"]] != [1]:
            raise Fail(f"release 1 went live, and the answer names {r['releases']}")
        # Where the process that ships rows runs, it says how far it is; where it does not, no count is certain.
        if p.direct and r["uncertain_before"] is None:
            raise Fail("nothing says how far the store is, and these counts are not said to be uncertain")
        if not p.direct:  # what was left out of any app is told once a minute, and until then the store is behind
            _until("the store to have everything up to now", lambda: (lambda r: r and not any(m["until"] >= r["to"] for m in r["missing"]))(read()), STORED_S, 3)
        if apps.call("GET", f"/{p.app['id']}/requests?release=2")["total"]["requests"]:
            raise Fail("release 2 never ran and has requests")
        return p.how.replace("lines", "visits")


@check("apps.metrics_history", "lifecycle", kind="correctness", cost="light", serial=True)
def metrics_history(ctx):
    """What an app's VMs used comes back over 6 hours and a month: CPU on average, memory added up, the fullest disk, and one VM alone."""
    with apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "requests")
        b = apps.call("GET", f"/{empty['id']}/metrics?range=6h")
        if b["points"] or b["step_s"] != 300:
            raise Fail(f"an app that never ran has measurements: {str(b)[:200]}")
        p = Printing(ctx, apps, empty)
        if p.direct:
            row = {"org_id": p.org, "app_id": p.app["id"], "minute": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:00"), "release": 1, "disk_total_mb": 1000}
            rows = [row | {"sandbox_id": p.vm, "cpu_pct": 10, "mem_mb": 100, "mem_limit_mb": 512, "disk_used_mb": 400}, row | {"sandbox_id": p.vm + "2", "cpu_pct": 30, "mem_mb": 200, "mem_limit_mb": 512, "disk_used_mb": 700}]
            for _ in range(2):  # an insert whose answer was lost is sent again
                _store(ctx, "app_vm_samples", rows)

        def read(query):
            return apps.call("GET", f"/{p.app['id']}/metrics?{query}")
        all_ = _until("a measurement of the app", lambda: (lambda r: r if r["points"] and r["points"][-1]["mem_mb"] else None)(read("range=6h")), 240, 5)["points"][-1]
        if p.direct:
            got = {k: all_[k] for k in ("cpu_pct", "mem_mb", "vms", "mem_limit_mb", "disk_used_mb", "disk_limit_mb")}
            if got != {"cpu_pct": 20, "mem_mb": 300, "vms": 2, "mem_limit_mb": 1024, "disk_used_mb": 700, "disk_limit_mb": 1000}:
                raise Fail(f"two VMs, at 10 and 30 % CPU with 100 and 200 MB and disks 400 and 700 of 1000 MB full, read as {got}")
        elif not all_["mem_limit_mb"] or all_["mem_mb"] > all_["mem_limit_mb"]:
            raise Fail(f"memory in use does not fit its limit: {all_}")
        one = read(f"range=30d&vm={p.vm}")
        if not one["points"] or one["points"][-1]["vms"] != 1:
            raise Fail(f"one VM alone over a month: {str(one)[:300]}")
        if read("range=30d&vm=sbx_none")["points"]:
            raise Fail("a VM the app never had has measurements")
        return p.how.replace("lines", "samples")


@check("apps.telemetry_usage", "lifecycle", kind="correctness", cost="light", serial=True)
def telemetry_usage(ctx):
    """An app's page can say how long its logs and metrics are kept, what it stored today of how much, and what was left out and until when."""
    with apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "requests")

        def read(app):
            b = apps.call("GET", f"/{app['id']}/telemetry")
            return b["day"], {s["signal"]: s for s in b["signals"]}
        day, of = read(empty)
        if set(of) != {"logs", "requests", "samples"} or any(s["stored"]["app"]["rows"] or s["left_out"] or s["resumes_at"] for s in of.values()):
            raise Fail(f"an app that never ran has used some of its day: {str(of)[:300]}")
        if (of["logs"]["kept_days"], of["requests"]["kept_days"]) != (7, 31) or any(s["limit"]["app"]["bytes"] <= 0 or s["limit"]["org"]["bytes"] < s["limit"]["app"]["bytes"] for s in of.values()):
            raise Fail(f"how long it is kept, or how much of it: {str(of)[:300]}")
        p = Printing(ctx, apps, empty)
        if not p.direct:
            apps.visit(p.app, "/")
            now = _until("what the app stored today", lambda: (lambda s: s if s["requests"]["stored"]["app"]["rows"] else None)(read(p.app)[1]), 480, 10)  # it is told every 5 minutes
            for name, s in now.items():
                if s["limit"] != of[name]["limit"] or any(s["stored"][w][k] > s["limit"][w][k] for w in ("app", "org") for k in ("rows", "bytes")):
                    raise Fail(f"{name}: more was stored than the limit of a day, or the limit changed: {str(s)[:300]}")
                if s["resumes_at"] and (s["resumes_at"] != day["until"] or not any(x["reason"].endswith("_day") for x in s["left_out"])):
                    raise Fail(f"{name}: it resumes at {s['resumes_at']} and no limit of the day was reached: {str(s)[:300]}")
            return "rows came from the app's own visits; no app reaches a day's limit here, so what an answer says once one is reached was not seen"
        row = {"org_id": p.org, "app_id": p.app["id"], "minute": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:00"), "signal": "logs", "writer": uuid.uuid4().hex, "flush": 1}
        rows = [row | {"row": 0, "reason": "stored", "rows": 10, "bytes": 1000}, row | {"row": 1, "reason": "app_day", "rows": 4, "bytes": 400}]
        for _ in range(2):  # an insert whose answer was lost is sent again
            _store(ctx, "app_usage", rows)
        logs = _until("what was stored to be told", lambda: (lambda s: s if s["stored"]["app"]["rows"] else None)(read(p.app)[1]["logs"]), STORED_S, 2)
        left = [(x["reason"], x["rows"], x["bytes"]) for x in logs["left_out"]]
        if logs["stored"]["app"] != {"rows": 10, "bytes": 1000} or left != [("app_day", 4, 400)] or logs["resumes_at"] != day["until"]:
            raise Fail(f"10 lines stored and 4 left out over the day's limit read as {str(logs)[:400]}")
        code, b, _ = ctx.req("GET", f"/v1/apps/{p.app['id']}/telemetry?range=1h", retry_503=False)
        if code != 400:
            raise Fail(f"an unknown parameter -> HTTP {code}: {str(b)[:160]}")
        return p.how.replace("lines", "rows")


@check("apps.metrics_sampled", "lifecycle", kind="correctness", cost="light", serial=True)
def metrics_sampled(ctx):
    """What an app's VM uses, as its host reports it, is stored minute by minute and comes back over /metrics. This check puts nothing in."""
    with apps_on(ctx) as apps:
        _needs_store(ctx, apps, "requests")
        if _write_url(ctx):
            raise Skip("no host runs VMs on this target, so nothing reports what one uses")
        app = apps.create({"kind": "image", "image": IMAGE})
        apps.live(app["id"], app["deployment"]["id"])
        vm = apps.call("GET", f"/{app['id']}")["currentSandboxId"]

        def points(query):
            return [p for p in apps.call("GET", f"/{app['id']}/metrics?{query}")["points"] if p["mem_mb"] is not None]

        def two_minutes():  # one VM alone is known to the store and nobody else
            got = [p for p in points(f"range=1h&vm={vm}") if p["disk_used_mb"] is not None]
            return got if len(got) >= 2 else None
        stored = _until("two minutes of the VM to be stored", two_minutes, 420, 5)
        for p in stored:
            if p["vms"] != 1 or not 0 < p["mem_mb"] <= p["mem_limit_mb"] or not 0 <= p["disk_used_mb"] <= p["disk_limit_mb"]:
                raise Fail(f"one VM's minute cannot be: {p}")
        # The app's own record of the hour is made in the control plane's database, of the same reports.
        mine = {p["t"] // 60: p for p in points("range=1h")}
        both = [(p, mine[p["t"] // 60]) for p in stored if p["t"] // 60 in mine]
        if not both or any(abs(a["mem_mb"] - b["mem_mb"]) > 0.25 * a["mem_limit_mb"] for a, b in both):
            raise Fail(f"the store and the app's own record tell of different VMs: {stored} and {list(mine.values())}")
        longer = points("range=6h")
        if not longer or longer[-1]["vms"] != 1 or longer[-1]["disk_used_mb"] is None:
            raise Fail(f"the VM is not in the last 6 hours: {str(longer)[:300]}")
        last = stored[-1]
        for k in ("cpu_pct", "mem_mb", "mem_limit_mb", "disk_used_mb", "disk_limit_mb"):
            ctx.metric(k, last[k])
        return f"{len(stored)} minutes of {vm}: {last['mem_mb']} of {last['mem_limit_mb']} MB, disk {last['disk_used_mb']} of {last['disk_limit_mb']} MB"
