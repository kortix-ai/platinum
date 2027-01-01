"""Continuity: which user workflows stay uninterrupted under load (CONTINUITY.md is the spec).

A *victim* workflow (W1–W16) runs in the target's own org while an *aggressor* load condition
(C1–C20, aggressors.py) runs in other orgs. Each cell gets ✓ uninterrupted / ~ degraded /
✗ interrupted / ? unproven / — not applicable, from ≥3 repetitions, against a no-load baseline (C0)
measured in the same run.

  continuity.matrix   rows × cols × reps     GIGA_CONT_ROWS, GIGA_CONT_COLS, GIGA_CONT_REPS
  continuity.cell     one cell + its C0      GIGA_CONT_CELL=W5:C2

Both are opt-in (GIGA_CONTINUITY=1): a matrix holds a host for many minutes.

Victims:
  episodic     an existing giga check run as the workflow (its step timings are the steps);
               W8 (long-lived agent) is its own: RAM + process + counter through 3 resumes
  continuous   W5 terminal (PTY echo every 200 ms), W6 live preview (20 req/s + 4 WebSockets
               every 500 ms), W7 log stream (a numbered line every 50 ms) sample for the
               whole window; each repetition is a slice of it
  window       W16: boxes stopped before the aggressor starts, resumed after it ends

Grading (per repetition, then per cell):
  ✗  a step failed or answered wrong; a continuous gap over its budget; lost state; or the
     workflow could not start
  ~  correct and uninterrupted, but a step slower than budget × its C0 median AND by more than
     SLACK_MS (an absolute noise floor: a 40 ms step going to 70 ms is noise, not degradation)
  ✓  otherwise, with complete sampling, repetitions and a healthy C0 baseline
  cell = ✗ if any repetition is ✗; ? if evidence is incomplete; ~ if any is ~; else ✓.
  State loss is SEVERITY-1. Skipped repetitions never establish continuity.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import time
import urllib.parse
import urllib.request

import core
import gutil as g
import loadkit as lk
from core import Fail, Skip, StateLoss, StateProbeIncomplete, check, clock

SLACK_MS = float(os.environ.get("GIGA_CONT_SLACK_MS", "150"))
GRADE_ORDER = {"✓": 0, "~": 1, "?": 2, "✗": 3, "—": -1}

# id: (kind, what, latency budget factor, gap budget ms)
ROWS = {
    "W1": ("episodic", ["flow.agent_quick_session"], 1.5, None),
    "W2": ("episodic", ["flow.agent_coding_session"], 1.5, None),
    "W3": ("episodic", ["flow.ci_job"], 1.5, None),
    "W4": ("episodic", ["flow.data_job_200mb"], 1.5, None),
    "W5": ("continuous", "terminal", 2.0, 1000),
    "W6": ("continuous", "preview", 2.0, 2000),
    "W7": ("continuous", "logstream", 2.0, 1000),
    "W8": ("custom", "long_lived_agent", 2.0, None),
    "W9": ("episodic", ["flow.fork_fanout_5"], 2.0, None),
    "W10": ("episodic", ["snapshot.clone_from_snapshot"], 2.0, None),   # template from-snapshot is admin-only
    "W11": ("episodic", ["flow.docker_in_sandbox"], 2.0, None),
    "W12": ("episodic", ["flow.long_lived_autostop_wake"], 2.0, None),
    "W13": ("episodic", ["volume.deep.mounts_rw_ro_two_sandboxes"], 2.0, None),
    "W14": ("episodic", ["secrets.binding_injects_on_egress"], 2.0, None),
    "W15": ("episodic", ["compat.e2b_py_sdk", "compat.daytona_py_sdk"], 2.0, None),
    "W16": ("window", "idle_box", 2.0, None),
}
COLS = [f"C{i}" for i in range(21)]


def _env_list(name, default):
    v = os.environ.get(name)
    return [x.strip() for x in v.split(",") if x.strip()] if v else list(default)


def _intensity(ctx):
    return os.environ.get("GIGA_CONT_INTENSITY") or ctx.t.meta.get("continuity_intensity") or (
        "large" if ctx.t.meta.get("load_scale") == "large" else "knee" if lk.host_target(ctx) else "small")


def _vctx(ctx):
    """A fresh client in the victim's org: own timings, own cleanup, same run id."""
    return core.Ctx(ctx.t, ctx.run_id)


def continuity_ctx(ctx):
    """The matrix's client. GIGA_CONT_TEMPLATE / meta.continuity_template swap the target's template
    for one with a small minimum shape: the twin's kortix-twin needs 4 vCPU / 8 GB a box, so its
    one 8-CPU host fits the victims or a storm, never both. The swap drops min_shape (it belongs
    to the target's own template) and uses a 1c / 1 GB shape; aggressors inherit it."""
    tpl = os.environ.get("GIGA_CONT_TEMPLATE") or ctx.t.meta.get("continuity_template")
    if not tpl or tpl == ctx.t.template:
        return ctx
    t = ctx.t
    nt = core.Target(name=t.name, api=t.api, key=t.key, allow=t.allow, template=tpl, shape=(1, 1024, 10),
                     budget_sandboxes=t.budget_sandboxes, meta={**t.meta, "min_shape": None}, run_budget=t.run_budget)
    return core.Ctx(nt, ctx.run_id)


def _med(v):
    v = sorted(x for x in v if x is not None)
    return v[len(v) // 2] if v else None


# ============================================================================= SSE follower

class _Follow(threading.Thread):
    """Follows /processes/:h/stream and hands (arrival_time, text) chunks to on_data; reconnects
    from the last offset when the stream ends (max_seconds) or breaks, recording the outage."""

    def __init__(self, c, sid, handle, on_data, stop):
        super().__init__(daemon=True)
        self.c, self.sid, self.h, self.on_data, self.stop = c, sid, handle, on_data, stop
        self.offset, self.dropped, self.reconnects, self.errors = 0, 0, 0, []
        self.integrity = []
        self.exited = False

    def issues(self, t0, t1):
        return [why for t, why in list(self.integrity) if t0 <= t <= t1]

    def _event(self, event, data):
        now = time.time()
        if not isinstance(data, dict):
            self.integrity.append((now, "stream event data is not an object"))
            return
        if event == "stdout":
            text, offset, dropped = data.get("data"), data.get("offset"), data.get("dropped", 0)
            if (not isinstance(text, str) or data.get("encoding", "utf8") != "utf8"
                    or type(offset) is not int or offset < 0 or type(dropped) is not int or dropped < 0):
                self.integrity.append((now, "stream stdout has invalid data, encoding, offset or dropped count"))
                return
            expected = self.offset + len(text.encode("utf-8")) + dropped
            if offset != expected:
                self.integrity.append((now, f"stream stdout offset {offset}, expected {expected} (previous {self.offset})"))
            if dropped:
                self.integrity.append((now, f"stream reported {dropped} dropped bytes"))
                self.dropped += dropped
            # A replay must not move the reconnect cursor backwards.
            self.offset = max(self.offset, offset)
            self.on_data(now, text)
        elif event == "exit":
            self.integrity.append((now, f"continuous process exited (code {data.get('exit_code')})"))
            self.exited = True
        elif event == "error":
            self.errors.append((now, str(data)[:120]))

    def _read_response(self, response):
        """SSE IDs are consecutive within each connection; stdout offsets span reconnects."""
        event, event_id, parts, seq = None, None, [], 0
        for raw in response:
            if self.stop.is_set():
                return
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if parts:
                    if event_id != str(seq + 1):
                        self.integrity.append((time.time(), f"stream event id {event_id!r}, expected {seq + 1}"))
                    if event_id and event_id.isdecimal():
                        seq = int(event_id)
                    else:
                        seq += 1
                    try:
                        data = json.loads("\n".join(parts))
                    except (ValueError, TypeError):
                        self.integrity.append((time.time(), "stream event is not valid JSON"))
                    else:
                        self._event(event, data)
                    if self.exited or event == "end":
                        return
                event, event_id, parts = None, None, []
                continue
            if line.startswith(":"):
                continue
            field, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if field == "event":
                event = value
            elif field == "id":
                event_id = value
            elif field == "data":
                parts.append(value)
        if parts:
            self.integrity.append((time.time(), "stream ended inside an SSE event"))

    def run(self):
        while not self.stop.is_set() and not self.exited:
            url = (self.c.t.api + f"/v1/sandboxes/{self.sid}/processes/{self.h}/stream"
                   f"?max_seconds=1800&stdout_offset={self.offset}")
            req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self.c.t.key}",
                                                       "Accept": "text/event-stream", "User-Agent": "giga-eval/1"})
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    self._read_response(resp)
            except Exception as e:  # noqa: BLE001 — the outage is the measurement; reconnect
                self.errors.append((time.time(), f"{type(e).__name__}: {str(e)[:100]}"))
                self.stop.wait(0.5)
            self.reconnects += 1


class _Closed(Exception):
    """The server sent a WebSocket close frame (code, reason)."""

    def __init__(self, code, reason=""):
        super().__init__(f"closed {code} {reason}")
        self.code, self.reason = code, reason


class _WrongEcho(Fail):
    """A WebSocket answered with an invalid data frame, not a reconnectable transport drop."""


def _proc(c, sid, body):
    code, b, _ = c.req("POST", f"/v1/sandboxes/{sid}/processes", body, timeout=60)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("handle"):
        raise Fail(f"start process -> {code}: {str(b)[:160]}")
    return b["handle"]


def _gaps(times, t0, t1):
    """Gaps (ms) between consecutive event times inside [t0, t1], including the edges."""
    pts = [t0] + sorted(t for t in times if t0 <= t <= t1) + [t1]
    return [round((b - a) * 1000.0, 1) for a, b in zip(pts, pts[1:])]


def _gap_at(times, t0, t1):
    """Wall time where the longest gap began (to line it up with what else ran then)."""
    pts = [t0] + sorted(t for t in times if t0 <= t <= t1) + [t1]
    if len(pts) < 2:
        return None
    i = max(range(len(pts) - 1), key=lambda k: pts[k + 1] - pts[k])
    return round(pts[i], 3)


# ============================================================================= continuous victims

class Continuous:
    """setup() before the aggressor; sampling runs in threads; slice(t0, t1) is one repetition."""
    row = "W?"

    def __init__(self, ctx):
        self.ctx, self.c = ctx, _vctx(ctx)
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.threads = []

    def teardown(self):
        self.stop.set()
        for th in self.threads:
            th.join(timeout=20)
        for sid in list(self.c.sandboxes):
            try:
                self.c.delete(sid)
            except Exception:  # noqa: BLE001
                pass

    def _thread(self, fn):
        th = threading.Thread(target=fn, daemon=True)
        th.start()
        self.threads.append(th)


class Terminal(Continuous):
    """W5: a PTY shell loop; a numbered line typed every 200 ms must come back as E:<n>."""
    row = "W5"

    def setup(self):
        import checks_flows as fl
        self.sid = fl.make(self.c)
        self.h = _proc(self.c, self.sid, {"cmd": ["sh", "-c", 'while IFS= read -r l; do echo "E:$l"; done'], "pty": True})
        self.sent, self.got, self.send_err = {}, {}, []
        self.attempted, self.echo_err = {}, []
        self.wrote = {}   # n -> when that line's stdin write returned (the typer waits for it)
        self.shed = {}    # n -> seconds that write spent in 429 back-off before it was accepted
        self.buf = ""
        self.last_echo = -1
        self.follow = _Follow(self.c, self.sid, self.h, self._on_data, self.stop)
        self.follow.start()
        self.threads.append(self.follow)
        self._thread(self._type)
        g.until(lambda: len(self.got) >= 3, 30, 0.5, "the terminal echoing")

    def _on_data(self, t, text):
        with self.lock:
            self.buf += text
            *full, self.buf = self.buf.split("\n")
            for line in full:
                line = line.rstrip("\r")
                m = re.fullmatch(r"E:(\d+)", line)
                if not m:
                    # A PTY also echoes the typed input, without the application's E: prefix.
                    if line and not line.isdecimal():
                        self.echo_err.append((t, f"terminal returned invalid echo {line[:80]!r}"))
                    continue
                n = int(m.group(1))
                if n not in self.attempted:
                    self.echo_err.append((t, f"terminal echoed untyped line #{n}"))
                if n in self.got or n <= self.last_echo:
                    self.echo_err.append((t, f"terminal duplicated/reordered echo #{n}"))
                self.last_echo = max(self.last_echo, n)
                self.got.setdefault(n, t)

    def _type(self):
        n = 0
        while not self.stop.is_set():
            t = time.time()
            with self.lock:
                self.attempted[n] = t
            b0 = getattr(core._tls, "backoff", 0.0)   # Ctx.req adds every 429 back-off it slept here
            code, b, _ = self.c.req("POST", f"/v1/sandboxes/{self.sid}/processes/{self.h}/stdin",
                                    {"data": f"{n}\n"}, timeout=30)
            done = time.time()
            with self.lock:
                if code == 200:
                    self.sent[n] = t
                    self.wrote[n] = done
                    shed = getattr(core._tls, "backoff", 0.0) - b0
                    if shed > 0:
                        self.shed[n] = shed
                else:
                    self.send_err.append((t, code))
            n += 1
            self.stop.wait(max(0.0, 0.2 - (time.time() - t)))

    def gap_cause(self, ga, gb):
        """Which leg a silence [ga, gb] was spent in. The typer sends the next line only after the
        previous stdin write returned, so a slow write shows up as a gap too: say which it was.
        2026-10-18 nightly: W5 went 1.4–2.1 s silent ~10 times under the 2× prod mix and nothing
        said whether the write (POST /stdin) or the echo (the SSE stream) had stalled."""
        with self.lock:
            spans = [(self.sent[n], self.wrote[n], self.shed.get(n, 0.0)) for n in self.sent if n in self.wrote]
            errs = [e for e in self.follow.errors if ga - 1 <= e[0] <= gb + 1]
        blocked = sum(max(0.0, min(b, gb) - max(a, ga)) for a, b, _ in spans)
        inside = [(b - a, sh) for a, b, sh in spans if a < gb and b > ga]
        slowest, shed = max(inside, default=(0.0, 0.0))
        gap = max(1e-6, gb - ga)
        if blocked >= 0.5 * gap and shed > 0:
            leg = (f"the stdin write (POST /processes/:h/stdin) was refused 429 rate_limited and accepted after "
                   f"{shed:.1f} s of client back-off ({slowest * 1000:.0f} ms in all)")
        elif blocked >= 0.5 * gap:
            leg = f"the stdin write (POST /processes/:h/stdin) took {slowest * 1000:.0f} ms"
        else:
            leg = (f"the lines were written within {slowest * 1000:.0f} ms but the echo stream "
                   f"(SSE /processes/:h/stream) delivered nothing")
        if errs:
            leg += f"; the stream broke and reconnected ({errs[0][1][:60]})"
        return leg

    def slice(self, t0, t1):
        with self.lock:
            sent = {n: t for n, t in self.sent.items() if t0 <= t <= t1}
            got = {n: t for n, t in self.got.items() if t <= t1}
            errs = [e for e in self.send_err if t0 <= e[0] <= t1]
            why = [why for t, why in self.echo_err if t0 <= t <= t1]
        lat = [(got[n] - t) * 1000.0 for n, t in sent.items() if n in got]
        lost = [n for n, t in sent.items() if n not in got and t < t1 - ROWS[self.row][3] / 1000]
        echoes = [t for n, t in got.items() if n in self.attempted and t0 <= t <= t1]
        gaps = _gaps(echoes, t0, t1)
        why += self.follow.issues(t0, t1)
        if lost:
            why.append(f"{len(lost)} typed line(s) never echoed (first #{min(lost)})")
        if errs:
            why.append(f"{len(errs)} stdin write(s) refused ({errs[0][1]})")
        at = _gap_at(echoes, t0, t1)
        mg = max(gaps) if gaps else None
        cause = self.gap_cause(at, at + mg / 1000.0) if (at is not None and mg and mg > ROWS["W5"][3]) else None
        return {"lat": lk.dist(lat), "max_gap_ms": mg, "n": len(sent), "n_echo": len(echoes),
                "duration_s": t1 - t0, "max_gap_at": at, "gap_cause": cause,
                "wrong": why, "errors": [e[1] for e in self.follow.errors if t0 <= e[0] <= t1][:3]}


class LogStream(Continuous):
    """W7: a numbered line every 50 ms, followed over the stream; none missing, none out of order."""
    row = "W7"

    def setup(self):
        import checks_flows as fl
        self.sid = fl.make(self.c)
        self.h = _proc(self.c, self.sid, {"cmd": ["sh", "-c", 'i=0; while :; do echo "L $i"; i=$((i+1)); sleep 0.05; done']})
        self.lines, self.order_err, self.buf = [], [], ""

        self.follow = _Follow(self.c, self.sid, self.h, self._on_data, self.stop)
        self.follow.start()
        self.threads.append(self.follow)
        g.until(lambda: len(self.lines) >= 10, 30, 0.5, "the log stream flowing")

    def _on_data(self, t, text):
        with self.lock:
            self.buf += text
            *full, self.buf = self.buf.split("\n")
            for line in full:
                m = re.fullmatch(r"L (\d+)\r?", line)
                if not m:
                    self.order_err.append((t, "valid numbered line", repr(line[:80])))
                    continue
                n = int(m.group(1))
                expected = self.lines[-1][1] + 1 if self.lines else 0
                if n != expected:
                    self.order_err.append((t, expected, n))
                self.lines.append((t, n))

    def slice(self, t0, t1):
        with self.lock:
            inside = [(t, n) for t, n in self.lines if t0 <= t <= t1]
            bad = [e for e in self.order_err if t0 <= e[0] <= t1]
        gaps = _gaps([t for t, _ in inside], t0, t1)
        why = self.follow.issues(t0, t1)
        if bad:
            why.append(f"{len(bad)} missing/out-of-order/invalid line(s) (expected {bad[0][1]}, got {bad[0][2]})")
        return {"lat": None, "max_gap_ms": max(gaps) if gaps else None, "n": len(inside), "wrong": why,
                "duration_s": t1 - t0,
                "max_gap_at": _gap_at([t for t, _ in inside], t0, t1),
                "errors": [e[1] for e in self.follow.errors if t0 <= e[0] <= t1][:3]}


class Preview(Continuous):
    """W6: a guest app answers 20 req/s through the edge; 4 WebSockets echo every 500 ms."""
    row = "W6"
    WS_GAP_MS = 1000

    def __init__(self, ctx):
        super().__init__(ctx)
        # Instances in the same run must not accept one another's app responses.
        self.mark = f"giga-cont-{self.c.run_id}-{os.urandom(16).hex()}"

    def setup(self):
        import checks_deep_network as nw
        self.nw = nw
        sid, _ = self.c.create(template=nw._tpl(self.c))
        self.c.wait_state(sid, {"running"}, timeout=120)
        self.sid = sid
        nw._serve(self.c, sid, 8795, mark=self.mark)
        self.url = nw._expose(self.c, sid, 8795, public=True)["url"]
        nw._need_edge(self.url)
        nw._wait_edge(g.url_with_path(self.url, "hello"), 200, timeout=60, what="the preview")
        self.http, self.ws, self.closes = [], {}, []
        for w in range(4):
            self._thread(lambda w=w: self._http_worker(w))
        for k in range(4):
            self.ws[k] = []
            self._thread(lambda k=k: self._ws_worker(k))
        g.until(lambda: sum(1 for r in self.http if r[2]) >= 5 and all(len(v) >= 1 for v in self.ws.values()), 45, 0.5,
                "the preview and its WebSockets answering")

    def _http_worker(self, w):
        hello = g.url_with_path(self.url, "continuity/hello")
        while not self.stop.is_set():
            t = time.time()
            c0 = clock()
            challenge = os.urandom(16).hex()
            code, _, body = self.nw._edge(hello, headers={"X-Giga-Preview-Challenge": challenge}, timeout=15)
            ms = (clock() - c0) * 1000.0
            ok = code == 200 and body == b"giga-preview:" + self.mark.encode() + b":" + challenge.encode()
            with self.lock:
                self.http.append((t, time.time(), ok, code, ms))
            self.stop.wait(max(0.0, 0.2 - (time.time() - t)))

    @staticmethod
    def _echo(ws, msg):
        """Send msg and return the next DATA frame. Control frames are not echoes: a ping is
        answered and skipped, a pong skipped, and a close raises _Closed. Before 2026-10-18 the
        first frame was compared whatever its opcode, so the CP's 1012 "server restarting" close
        at a blue-green cut (server.ts closes every live WebSocket 1012 on SIGTERM so clients
        reconnect) was graded "echo came back wrong", as if the app had answered garbage."""
        ws.send(msg)
        while True:
            op, data = ws.recv()
            if op == 9:
                ws.send(data, op=10)
                continue
            if op == 10:
                continue
            if op == 8:
                code = int.from_bytes(data[:2], "big") if len(data) >= 2 else None
                raise _Closed(code, data[2:].decode("utf-8", "replace")[:60])
            if op not in (1, 2):
                raise _WrongEcho(f"WebSocket returned opcode {op}, not a text/binary data frame")
            return data

    def _ws_worker(self, k):
        url = g.url_with_path(self.url, "continuity/ws")
        ws, n = None, 0
        while not self.stop.is_set():
            t = time.time()
            try:
                if ws is None:
                    ws = self.nw._WS(url, timeout=15)
                    if ws.status != 101:
                        raise Fail(f"ws upgrade {ws.status}")
                    if not ws.accept_ok():
                        raise _WrongEcho("WebSocket upgrade has an invalid Sec-WebSocket-Accept")
                msg = f"{k}:{n}:{os.urandom(16).hex()}".encode()
                c0 = clock()
                data = self._echo(ws, msg)
                ok = data == b"giga-preview:" + self.mark.encode() + b":" + msg
                with self.lock:
                    self.ws[k].append((time.time(), ok, (clock() - c0) * 1000.0, None))
                n += 1
            except _WrongEcho:
                with self.lock:
                    self.ws[k].append((time.time(), False, None, None))
                if ws:
                    ws.close()
                ws = None
            except _Closed as e:
                # The server asked this client to reconnect: a browser does so at once, so do we
                # (no 0.5 s pause). Whether the reconnect fits the gap budget is the measurement.
                now = time.time()
                with self.lock:
                    again = any(now - tc < 2.0 for tc, _, kk in self.closes if kk == k)
                    self.ws[k].append((now, False, None, f"closed by the server ({e.code} {e.reason})".strip()))
                    self.closes.append((now, e.code, k))
                ws.close()
                ws = None
                if not again:   # a server that closes every new socket at once gets the normal pace
                    continue
            except Exception as e:  # noqa: BLE001 — a drop is the measurement; reconnect
                with self.lock:
                    self.ws[k].append((time.time(), False, None, f"{type(e).__name__}: {str(e)[:80]}"))
                if ws:
                    ws.close()
                ws = None
            self.stop.wait(max(0.0, 0.5 - (time.time() - t)))
        if ws:
            ws.close()

    def slice(self, t0, t1):
        with self.lock:
            h = [r for r in self.http if t0 <= r[1] <= t1]
            ws = {k: [r for r in v if t0 <= r[0] <= t1] for k, v in self.ws.items()}
        ok_t = [r[1] for r in h if r[2]]
        gaps = _gaps(ok_t, t0, t1)
        ws_gaps = {k: max(_gaps([r[0] for r in v if r[1]], t0, t1) or [0]) for k, v in ws.items()}
        why = []
        wrong = [r for r in h if r[3] == 200 and not r[2]]
        if wrong:
            why.append(f"{len(wrong)} preview answer(s) with wrong app identity or stale/invalid challenge response")
        ws_bad = [r for v in ws.values() for r in v if not r[1] and r[3] is None]
        if ws_bad:
            why.append(f"{len(ws_bad)} WebSocket echo(es) came back wrong (wrong app identity or stale/invalid challenge response)")
        ws_gap_socket = max(ws_gaps, key=ws_gaps.get) if ws_gaps else None
        ws_max = ws_gaps[ws_gap_socket] if ws_gap_socket is not None else 0
        ws_gap_at = (_gap_at([r[0] for r in ws[ws_gap_socket] if r[1]], t0, t1)
                     if ws_gap_socket is not None else None)
        closes = [c for c in self.closes if t0 <= c[0] <= t1]
        if ws_max > self.WS_GAP_MS:
            close_note = (f", across {len(closes)} server close(s) ({', '.join(sorted({str(c[1]) for c in closes}))})"
                          if closes else "")
            why.append(f"a WebSocket went {ws_max:.0f} ms without an echo (budget {self.WS_GAP_MS}){close_note}")
        notes = [f"{len(closes)} WebSocket(s) closed by the server ({', '.join(sorted({str(c[1]) for c in closes}))}) "
                 f"and reconnected; longest WebSocket silence {ws_max:.0f} ms"] if closes else []
        fails = [r for r in h if not r[2]]
        return {"lat": lk.dist([r[4] for r in h if r[2]]), "ws_rtt": lk.dist([r[2] for v in ws.values() for r in v if r[1]]),
                "max_gap_ms": max(gaps) if gaps else None, "ws_max_gap_ms": ws_max, "n": len(h),
                "ws_max_gap_at": ws_gap_at, "ws_max_gap_socket": ws_gap_socket,
                "duration_s": t1 - t0, "ws_samples": {k: sum(1 for r in v if r[1]) for k, v in ws.items()},
                "max_gap_at": _gap_at(ok_t, t0, t1), "ws_closes": len(closes), "notes": notes,
                "http_errors": len(fails), "codes": sorted({r[3] for r in fails})[:5], "wrong": why,
                "errors": [r[3] for v in ws.values() for r in v if r[3]][:3]}


CONTINUOUS = {"W5": Terminal, "W6": Preview, "W7": LogStream}


# ============================================================================= episodic victims

def run_episodic(ctx, row):
    """Run the row's check(s) as the workflow; {'status', 'steps': {name: ms}, 'detail'}."""
    _, ids, _, _ = ROWS[row]
    steps, status, detail, wall, failure_category, state_loss = {}, "pass", "", 0, None, False
    for cid in ids:
        chk = core.REGISTRY.get(cid)
        if not chk:
            return {"status": "skip", "steps": {}, "detail": f"no check {cid} in this build"}
        r = core.run_check(chk, ctx.t, ctx.run_id)
        state_loss = state_loss or core.is_state_loss(r)
        wall += r["wall_ms"]
        for k, v in (r.get("timings") or {}).items():
            if v:
                steps[f"{cid.split('.')[-1]}:{k}" if len(ids) > 1 else k] = _med(v)
        if r["status"] == "skip" and status == "pass":
            status, detail = "skip", r["detail"]
        elif r["status"] in ("fail", "error"):
            status, detail = r["status"], f"{cid}: {r['detail']}"[:400]
            failure_category = r.get("failure_category")
            break
    steps["_wall"] = wall
    return {"status": status, "steps": steps, "detail": detail, "failure_category": failure_category,
            "metrics": {"state_loss": int(state_loss)}}


def long_lived_agent(ctx, cycles=3):
    """W8: 1 GB-class state in RAM + a ticking counter survive `cycles` stop/resume while the
    aggressor runs. Any loss is SEVERITY-1."""
    import checks_flows as fl
    c = _vctx(ctx)
    steps, status, detail, failure_category = {}, "pass", "", None
    mb = int(os.environ.get("GIGA_CONT_W8_MB") or {"small": 128, "knee": 512, "large": 1024}[_intensity(ctx)])
    # The state must fit the box. It lives in /dev/shm, a tmpfs of half the guest's RAM, so with a
    # small continuity template (1 GB) even 512 MB fails "No space left on device" (healthy-lane
    # rerun ll-20261018T121204-c296: W8 ✗ 3/3 on that, not on the platform). A quarter of the RAM.
    mb = min(mb, max(64, int(c.t.shape[1]) // 4))
    try:
        t = clock()
        sid = fl.make(c)
        steps["create_to_first_exec"] = (clock() - t) * 1000
        sha, pid = lk.arm_state(c, sid, mb)
        # Written to a temp file and renamed: `echo > file` truncates first, and a probe that
        # lands between the truncate and the write reads an empty file. Under an aggressor the
        # writer can be descheduled right there (dev 20261023T175032-c87383, W8×C2: an empty
        # read was graded SEVERITY-1 "1 -> 0" though the RAM, the pid and the clock all matched).
        c.exec(sid, "setsid sh -c 'i=0; while :; do i=$((i+1)); echo $i > /run/giga.counter.t; "
                    "mv /run/giga.counter.t /run/giga.counter; sleep 0.2; done' "
                    "</dev/null >/dev/null 2>&1 & " + g.sh_wait_file("/run/giga.counter"))
        for k in range(1, cycles + 1):
            sample = c.exec(sid, "cat /run/giga.counter")[0].strip()
            if not sample.isdigit():
                raise StateProbeIncomplete(f"counter probe before resume {k} returned {sample[:80]!r}")
            before = int(sample)
            t = clock()
            g.stop(c, sid)
            steps[f"stop_{k}"] = (clock() - t) * 1000
            t = clock()
            g.start(c, sid)
            c.exec(sid, "true")
            steps[f"resume_{k}"] = (clock() - t) * 1000
            lk.verify_state(c, sid, sha, pid, f"W8 resume {k}")
            time.sleep(0.6)
            sample = c.exec(sid, "cat /run/giga.counter")[0].strip()
            if not sample.isdigit():
                raise StateProbeIncomplete(f"counter probe after resume {k} returned {sample[:80]!r}")
            after = int(sample)
            if after < before:
                raise StateLoss(f"counter rolled back across resume {k} ({before} -> {after})")
            if after == before:
                raise Fail(f"the counter process did not advance across resume {k} ({before} -> {after}); "
                           "nonprogress alone does not prove lost state")
    except Skip as e:
        status, detail = "skip", str(e)
    except Fail as e:
        status, detail = "fail", str(e)[:400]
        failure_category = e.category
    except Exception as e:  # noqa: BLE001
        status, detail = "fail", f"{type(e).__name__}: {e}"[:400]
    finally:
        for s in list(c.sandboxes):
            try:
                c.delete(s)
            except Exception:  # noqa: BLE001
                pass
    steps = {k: round(v, 1) for k, v in steps.items()}
    return {"status": status, "steps": steps, "detail": detail, "failure_category": failure_category,
            "severity": "SEVERITY-1" if failure_category == StateLoss.category else None}


class IdleBoxes:
    """W16: stopped before load, verified after load. The observed endpoints bracket
    dormancy; they are not continuous attestation of the guest's stopped state."""
    row = "W16"

    def __init__(self, ctx, n):
        self.ctx, self.c, self.n = ctx, _vctx(ctx), n
        self.armed = {}
        self.stopped_at = {}

    def setup(self):
        import checks_flows as fl
        for _ in range(self.n):
            sid = fl.make(self.c)
            self.armed[sid] = lk.arm_state(self.c, sid, 64)
            g.stop(self.c, sid)
            self.stopped_at[sid] = time.time()

    def finish(self):
        out = []
        for sid, (sha, pid) in self.armed.items():
            resume_started = time.time()
            t = clock()
            try:
                g.start(self.c, sid)
                self.c.exec(sid, "true")
                ms = (clock() - t) * 1000
                lk.verify_state(self.c, sid, sha, pid, "W16 idle box resume")
                rep = {"status": "pass", "steps": {"resume": round(ms, 1)}, "detail": ""}
            except Fail as e:
                rep = {"status": "fail", "steps": {}, "detail": str(e)[:300],
                       "failure_category": e.category,
                       "severity": "SEVERITY-1" if isinstance(e, StateLoss) else None}
            completed = time.time()
            rep.update(t=[self.stopped_at.get(sid), completed], observation_scope="dormant_window",
                       resume_started_at=resume_started, actual_completed_at=completed)
            out.append(rep)
        return out

    def teardown(self):
        for sid in list(self.c.sandboxes):
            try:
                self.c.delete(sid)
            except Exception:  # noqa: BLE001
                pass


# ============================================================================= grading

def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def _step_values(rep):
    steps = rep.get("steps") or {}
    timed = {k: v for k, v in steps.items() if not k.startswith("_")}
    # Checks without named timings still have a measured workflow, not a free latency pass.
    return timed or ({"_wall": steps["_wall"]} if "_wall" in steps else {})


def _coverage(row, rep):
    """Missing measurements are unproven, not zero-latency successes."""
    if ROWS[row][0] != "continuous":
        steps = _step_values(rep)
        return (["no workflow step timings"] if not steps else
                [f"invalid timing for {k}" for k, v in steps.items() if not _number(v)])
    cont = rep.get("cont") or {}
    missing = []
    if not _number(cont.get("duration_s")) or cont["duration_s"] <= 0:
        missing.append("no positive sampling window")
    if not _number(cont.get("n")) or cont["n"] <= 0:
        missing.append("no continuous samples")
    if not _number(cont.get("max_gap_ms")):
        missing.append("no measured continuous gap")
    for field in (("lat",) if row == "W5" else ("lat", "ws_rtt") if row == "W6" else ()):
        dist = cont.get(field) or {}
        if not _number(dist.get("n")) or dist["n"] <= 0 or not _number(dist.get("p99")):
            missing.append(f"no measured {field} samples")
    if row == "W5" and (not _number(cont.get("n_echo")) or cont["n_echo"] <= 0):
        missing.append("no terminal echoes")
    if row == "W6":
        channels = cont.get("ws_samples") or {}
        if any(not _number(channels.get(k, channels.get(str(k)))) or
               channels.get(k, channels.get(str(k), 0)) <= 0 for k in range(4)):
            missing.append("not all four WebSockets have echo samples")
        if not _number(cont.get("ws_max_gap_ms")):
            missing.append("no measured WebSocket gap")
    return missing


def baseline(c0_reps, row=None, required_reps=3):
    """Medians only from a complete, healthy C0. `_reps` records its evidence count."""
    required_reps = max(3, required_reps)
    if len(c0_reps) < required_reps:
        return {}
    # Preserve the original one-argument API; new callers should supply the known row.
    if row is None:
        cont = c0_reps[0].get("cont")
        if not cont:
            row = "W1"
        elif "ws_rtt" in cont or "ws_samples" in cont:
            row = "W6"
        elif "n_echo" in cont or cont.get("lat") is not None:
            row = "W5"
        else:
            row = "W7"
    if any(grade_rep(row, rep, {}, require_baseline=False)[0] != "✓" for rep in c0_reps):
        return {}
    steps = {}
    for rep in c0_reps:
        for k, v in _step_values(rep).items():
            steps.setdefault(k, []).append(v)
        cont = rep.get("cont") or {}
        for field, key in (("lat", "_lat_p99"), ("ws_rtt", "_ws_p99")):
            if (cont.get(field) or {}).get("p99") is not None:
                steps.setdefault(key, []).append(cont[field]["p99"])
    # Changing step coverage cannot silently establish a partial baseline.
    if any(len(values) != len(c0_reps) for values in steps.values()):
        return {}
    return {"_reps": len(c0_reps), **{k: _med(v) for k, v in steps.items()}}


def grade_rep(row, rep, base, *, require_baseline=True):
    """('✓'|'~'|'✗'|'?'|'—', [reasons], severity); proven failures take precedence."""
    _, _, factor, gap_budget = ROWS[row]
    if rep.get("status") == "fail":
        return "✗", [rep.get("detail", "")[:200] or "failed"], "SEVERITY-1" if core.is_state_loss(rep) else None
    cont = rep.get("cont") or {}
    if cont.get("wrong"):
        return "✗", cont["wrong"][:3], "SEVERITY-1" if core.is_state_loss(rep) else None
    gap = cont.get("max_gap_ms")
    if gap_budget and _number(gap) and gap > gap_budget:
        at = cont.get("max_gap_at")
        when = f" at {time.strftime('%H:%M:%S', time.gmtime(at))} UTC" if _number(at) else ""
        cause = f": {cont['gap_cause']}" if cont.get("gap_cause") else ""
        return "✗", [f"gap {gap:.0f} ms > {gap_budget} ms budget{when}{cause}"], None
    ws_gap = cont.get("ws_max_gap_ms")
    if row == "W6" and _number(ws_gap) and ws_gap > Preview.WS_GAP_MS:
        return "✗", [f"WebSocket gap {ws_gap:.0f} ms > {Preview.WS_GAP_MS} ms budget"], None
    if rep.get("status") == "skip":
        return "—", [rep.get("detail", "")[:160] or "workflow skipped"], None
    if rep.get("status") != "pass":
        return "?", [rep.get("detail", "")[:200] or "workflow did not produce a passing result"], None
    missing = _coverage(row, rep)
    values = _step_values(rep) if ROWS[row][0] != "continuous" else {}
    for field, key in (("lat", "_lat_p99"), ("ws_rtt", "_ws_p99")):
        if (cont.get(field) or {}).get("p99") is not None:
            values[key] = cont[field]["p99"]
    why = []
    if require_baseline:
        if not _number(base.get("_reps")) or base["_reps"] < 3:
            missing.append("no healthy C0 baseline with at least 3 repetitions")
        expected = set(values) | {k for k in base if not k.startswith("_") or k in ("_wall", "_lat_p99", "_ws_p99")}
        for k in sorted(expected):
            v, b = values.get(k), base.get(k)
            if not _number(v):
                missing.append(f"missing/invalid measurement for C0 step {k}")
            elif not _number(b):
                missing.append(f"no valid C0 timing for {k}")
            elif v > max(b * factor, b + SLACK_MS):
                name = {"_lat_p99": "latency p99", "_ws_p99": "WebSocket rtt p99"}.get(k, k)
                why.append(f"{name} {v:.0f} ms vs C0 {b:.0f} ms (> {factor}×)")
    notes = cont.get("notes") or []
    if missing:
        return "?", (missing[:3] + why[:1] + notes)[:5], None
    return ("~" if why else "✓"), (why[:4] + notes)[:5], None


def grade_cell(reps, required_reps=3):
    """Worst proven grade; incomplete evidence can never dilute an interruption or pass."""
    gs = [r.get("grade") for r in reps]
    if "✗" in gs:
        return "✗"
    if len(gs) < max(3, required_reps) or any(g not in ("✓", "~") for g in gs):
        return "?"
    return "~" if "~" in gs else "✓"


# ============================================================================= the matrix

def run_matrix(ctx, rows, cols, reps, cont_s=None, warmup_s=None, out_path=None):
    import aggressors  # noqa: F401 — registers C1–C20
    ctx = continuity_ctx(ctx)
    intensity = _intensity(ctx)
    cont_s = float(cont_s or os.environ.get("GIGA_CONT_SLICE_S") or (30 if intensity == "small" else 60))
    if not rows or any(r not in ROWS for r in rows) or any(c not in COLS for c in cols):
        raise Fail("continuity requires known, nonempty workflow rows and known columns")
    if reps < 1 or cont_s <= 0:
        raise Fail("continuity requires positive repetitions and sampling duration")
    warmup_s = float(warmup_s if warmup_s is not None else os.environ.get("GIGA_CONT_WARMUP_S", "30"))
    if "C0" in cols:
        cols = ["C0"] + [c for c in cols if c != "C0"]
    else:
        cols = ["C0"] + cols
    episodic = [r for r in rows if ROWS[r][0] in ("episodic", "custom")]
    continuous = [r for r in rows if ROWS[r][0] == "continuous"]
    window = [r for r in rows if ROWS[r][0] == "window"]
    results = {}   # (row, col) -> [rep dicts]
    agg_stats = {}
    log = []
    out_path = out_path or lk.load_dir(ctx, "continuity")

    def note(msg):
        log.append(f"{time.strftime('%H:%M:%S')} {msg}")

    for col in cols:
        note(f"column {col} ({intensity})")
        victims, idle = {}, None
        try:
            for r in continuous:
                v = CONTINUOUS[r](ctx)
                try:
                    v.setup()
                    victims[r] = v
                except Skip as e:
                    results[(r, col)] = [{"status": "skip", "detail": str(e)}]
                    v.teardown()
                except Exception as e:  # noqa: BLE001
                    status = "fail" if isinstance(e, Fail) else "error"
                    results[(r, col)] = [{"status": status, "detail": f"setup: {type(e).__name__}: {str(e)[:200]}"}]
                    v.teardown()
            if window:
                idle = IdleBoxes(ctx, reps)
                try:
                    idle.setup()
                except Exception as e:  # noqa: BLE001
                    status = "fail" if isinstance(e, Fail) else "error"
                    results[("W16", col)] = [{"status": status, "detail": f"setup: {str(e)[:200]}"}]
                    idle.teardown()
                    idle = None
            agg = None
            if col != "C0":
                agg = lk.aggressor(col, ctx, intensity=intensity, warmup_s=warmup_s)
                agg.__enter__()
                if agg.skipped:
                    note(f"{col} load unproven: {agg.skipped}")
            try:
                for k in range(reps):
                    if agg and agg.skipped:
                        break
                    t0 = time.time()
                    for r in episodic:
                        rep = run_episodic(ctx, r) if ROWS[r][0] == "episodic" else long_lived_agent(ctx)
                        rep["t"] = [round(t0, 1), round(time.time(), 1)]
                        results.setdefault((r, col), []).append(rep)
                    rest = cont_s - (time.time() - t0)
                    if continuous and rest > 0:
                        time.sleep(rest)
                    t1 = time.time()
                    for r, v in victims.items():
                        cont = v.slice(t0, t1)
                        results.setdefault((r, col), []).append({"status": "pass", "cont": cont, "steps": {},
                                                                 "t": [round(t0, 1), round(t1, 1)]})
                    note(f"{col} rep {k + 1}/{reps} done in {t1 - t0:.0f}s")
            finally:
                if agg:
                    agg.__exit__(None, None, None)
                    agg_stats[col] = agg.summary()
            if idle:
                results[("W16", col)] = idle.finish()
            if agg and agg.skipped:
                for r in rows:
                    results.setdefault((r, col), [{"status": "skip", "detail": f"{col}: {agg.skipped}"}])
        finally:
            for v in victims.values():
                v.teardown()
            if idle:
                idle.teardown()

    # grade against C0
    base = {r: baseline(results.get((r, "C0"), []), row=r, required_reps=reps) for r in rows}
    cells = {}
    sev = []
    for r in rows:
        for col in cols:
            reps_ = results.get((r, col), [])
            graded = []
            for rep in reps_:
                gr, why, s = grade_rep(r, rep, base[r], require_baseline=col != "C0")
                graded.append({"grade": gr, "why": why, "status": rep.get("status"),
                               "steps": {k: round(v, 1) if _number(v) else repr(v)
                                         for k, v in (rep.get("steps") or {}).items()},
                               "cont": rep.get("cont"), "t": rep.get("t")})
                if s:
                    sev.append(f"{r}×{col}: {why[0] if why else rep.get('detail', '')}")
            cell = grade_cell(graded, required_reps=reps)
            reasons = sorted({w for x in graded for w in (x.get("why") or [])})[:5]
            if len(graded) < max(3, reps):
                reasons.append(f"only {len(graded)}/{max(3, reps)} required repetitions recorded")
            if any(x["grade"] == "—" for x in graded):
                reasons.append("skipped repetitions leave continuity unproven")
            if col != "C0":
                load_issues = _load_issues(agg_stats.get(col))
                if load_issues:
                    reasons.extend(load_issues)
                    if cell != "✗":
                        cell = "?"
            cells[f"{r}|{col}"] = {"grade": cell, "reps": graded, "reasons": reasons}
    matrix = {"rows": rows, "cols": cols, "reps": reps, "intensity": intensity, "slice_s": cont_s,
              "warmup_s": warmup_s, "target": ctx.t.name, "run": ctx.run_id, "ts": time.time(),
              "cells": {k: {"grade": v["grade"], "reasons": v["reasons"]} for k, v in cells.items()},
              "baseline": base, "aggressors": agg_stats, "severity1": sev, "log": log}
    try:
        lk.save_rows([{"cell": k, **v} for k, v in cells.items()] + [{"matrix": matrix}], out_path)
        matrix["evidence"] = out_path
    except OSError as e:
        matrix["evidence_error"] = f"{type(e).__name__}: {e}"
        for cell in matrix["cells"].values():
            cell["reasons"].append(f"per-repetition evidence not saved: {matrix['evidence_error']}")
            if cell["grade"] != "✗":
                cell["grade"] = "?"
    return matrix


def render(m):
    """Text matrix: rows × cols with grades, then the reasons for every non-✓ cell."""
    cols = m["cols"]
    lines = ["      " + " ".join(f"{c:>4}" for c in cols)]
    for r in m["rows"]:
        lines.append(f"{r:>5} " + " ".join(f"{m['cells'].get(f'{r}|{c}', {}).get('grade', ' '):>4}" for c in cols))
    for k, v in m["cells"].items():
        if v["grade"] in ("~", "✗", "?", "—"):
            lines.append(f"  {k.replace('|', '×')} {v['grade']}: " + "; ".join(v["reasons"])[:200])
    if m.get("severity1"):
        lines.insert(0, "SEVERITY-1 (state loss): " + "; ".join(m["severity1"])[:300])
    return "\n".join(lines)


def _opt_in():
    if os.environ.get("GIGA_CONTINUITY") != "1":
        raise Skip("continuity runs only when asked (GIGA_CONTINUITY=1): a matrix holds a host for many minutes")


def _contract_breaks(m):
    """Cells the CONTINUITY.md contract forbids: any ✗ (C12/C13 same-host fast refusals are graded
    by the victim itself, so they do not reach ✗ for that reason), and every SEVERITY-1."""
    return [k for k, v in m["cells"].items() if v["grade"] == "✗"]


def _load_issues(stats):
    if not stats:
        return ["no aggressor evidence"]
    issues = []
    if stats.get("skipped"):
        issues.append(f"aggressor incomplete: {stats['skipped']}")
    if not _number(stats.get("rounds")) or stats["rounds"] < 1:
        issues.append("no completed aggressor rounds")
    if stats.get("still_running_after_join"):
        issues.append("aggressor still running after join")
    if stats.get("teardown_error"):
        issues.append(f"aggressor teardown unproven: {stats['teardown_error']}")
    return issues


def _require_proven(m):
    if m.get("severity1"):
        raise StateLoss("SEVERITY-1 state loss: " + "; ".join(m["severity1"])[:600])
    breaks = _contract_breaks(m)
    if breaks:
        raise Fail(f"{len(breaks)} interrupted cell(s): " + "; ".join(
            f"{k.replace('|', '×')}: {(m['cells'][k].get('reasons') or ['interrupted'])[0]}" for k in breaks)[:900])
    unproven = [k for k, v in m["cells"].items() if v.get("grade") not in ("✓", "~")]
    if unproven or not m["cells"]:
        raise Fail("UNPROVEN continuity: " + ("; ".join(
            f"{k.replace('|', '×')}: {(m['cells'][k].get('reasons') or ['missing evidence'])[0]}"
            for k in unproven)[:900] or "no cells"))


@check("continuity.matrix", "continuity", kind="perf", cost="heavy")
def continuity_matrix(ctx):
    """Workflows × load conditions (CONTINUITY.md): GIGA_CONT_ROWS / _COLS / _REPS select the
    matrix (default: the release subset W1, W5, W6, W7, W8 × C1, C2, C3, C6, 3 reps)."""
    _opt_in()
    rows = _env_list("GIGA_CONT_ROWS", ["W1", "W5", "W6", "W7", "W8"])
    cols = _env_list("GIGA_CONT_COLS", ["C1", "C2", "C3", "C6"])
    bad = [x for x in rows if x not in ROWS] + [x for x in cols if x not in COLS]
    if bad:
        raise Fail(f"unknown rows/cols: {bad}")
    reps = int(os.environ.get("GIGA_CONT_REPS", "3"))
    m = run_matrix(ctx, rows, cols, reps)
    ctx.metric("continuity", m)
    ctx.metric("continuity_text", render(m))
    for k, v in m["cells"].items():
        ctx.metric(f"cell:{k}", v["grade"])
    _require_proven(m)


@check("continuity.cell", "continuity", kind="perf", cost="heavy")
def continuity_cell(ctx):
    """One cell and its C0 baseline: GIGA_CONT_CELL=W5:C2 (debugging a matrix cell)."""
    _opt_in()
    spec = os.environ.get("GIGA_CONT_CELL", "")
    if ":" not in spec:
        raise Skip("set GIGA_CONT_CELL=<row>:<col>, e.g. W5:C2")
    r, col = spec.split(":", 1)
    m = run_matrix(ctx, [r], [col], int(os.environ.get("GIGA_CONT_REPS", "3")))
    ctx.metric("continuity", m)
    ctx.metric("continuity_text", render(m))
    _require_proven(m)
