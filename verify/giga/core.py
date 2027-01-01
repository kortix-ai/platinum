"""giga eval core: one contract for every check, every target, every result.

A CHECK is a function registered with @check. It receives a Ctx (a live API
client for one target, timers, a cleanup registry and a budget) and returns
nothing on success; it raises Fail (a broken contract) or Skip (does not apply
to this target). Timings it records with ctx.time(...) / ctx.metric(...) land
in its Result. The runner never lets one check's failure stop the others, and
deletes every sandbox a check created, whatever happened.

Two kinds:
  correctness  pass/fail: does the platform do what the docs promise
  perf         a measurement (start kinds, exec, files): the timings are the point,
               but a perf check still FAILS if what it measured was wrong
               (a resume whose RAM changed is not a fast resume, it is a broken one)

Targets carry a cost class: a check declares how expensive it is ("light",
"heavy", "destructive"), and a target allows a set of classes. Prod runs
"light" only, in its own budget.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
import traceback
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import dataclass, field

REGISTRY: dict[str, "Check"] = {}

# Every box a Ctx makes (create, fork, clone, restore) is reported to BORN_HOOK(ctx, sid) when it
# is set. The Load Lab engine writes them to the run's born.jsonl, so its sweep also finds what no
# tag can mark: a fork child carries the API's own metadata ({forkedFrom, snapshotId}), not ours.
BORN_HOOK = None
_SPAWN_RE = re.compile(r"^/v1/sandboxes(?:/([^/]+)/(?:fork|clone|restore|restore-from-backup))?$")


def tag_create(body, run_id):
    """A copy of a POST /v1/sandboxes body tagged metadata.giga_run=run_id (a caller's own value
    wins). A Load Lab run (ll-…) also names the box <run id>-<8 hex> unless the caller named it:
    a sweep finds it by either, and the name is what a person sees in a list. A copy, because
    callers reuse one body for a burst of creates, and names are unique per org."""
    if not isinstance(body, dict) or not run_id:
        return body
    meta = body.get("metadata") if isinstance(body.get("metadata"), dict) else {}
    out = {**body, "metadata": {"giga_run": run_id, **meta}}
    if str(run_id).startswith("ll-") and not out.get("name"):
        out["name"] = f"{run_id}-{secrets.token_hex(4)}"
    return out


def _spawned(path, b):
    """The id of the box a 2xx answer to POST <path> made, or None."""
    m = _SPAWN_RE.match(path.split("?")[0].rstrip("/"))
    if not m or not isinstance(b, dict):
        return None
    sid = None
    for k in ("id", "sandbox_id"):
        if str(b.get(k, "")).startswith("sbx_"):
            sid = b[k]
            break
    else:
        for k in ("sandbox", "clone", "fork"):
            if isinstance(b.get(k), dict) and str(b[k].get("id", "")).startswith("sbx_"):
                sid = b[k]["id"]
                break
    return sid if sid and sid != m.group(1) else None


def note_born(ctx, method, path, code, b):
    """Report the box a request made to BORN_HOOK (every raw-HTTP helper calls this too)."""
    if BORN_HOOK and method.upper() == "POST" and 200 <= int(code or 0) < 300:
        sid = _spawned(path, b)
        if sid:
            try:
                BORN_HOOK(ctx, sid)
            except Exception:  # noqa: BLE001 — bookkeeping must never fail a request
                pass


# User snapshots a check took and has not deleted (Ctx.snapshots). run_check deletes them whatever
# happened, before the check's sandboxes. Deleting the sandbox is not enough: in an org with durable
# snapshots (snapshotsDurable.ts) a snapshot outlives its sandbox and still counts against the org's
# cap (256), and no list shows a deleted sandbox. Dev's eval org filled it with snapshots of deleted
# giga boxes (2026-12-06..23), and from then on every POST /snapshot answered 409 snapshot_limit.
_SNAPSHOT_RE = re.compile(r"^/v1/sandboxes/([^/]+)/snapshot$")
_SNAPSHOT_DELETE_RE = re.compile(r"^/v1/sandboxes/(?:([^/]+)/)?snapshots/(snap_[^/]+)$")
_snapshots_lock = threading.Lock()
# How long cleanup waits, in all, for captures that answered 202 (the host still writing them) to be
# listed: a row, and its DELETE, only exist once the host reports the capture done.
SNAPSHOT_SETTLE_S = 60


def note_snapshot(ctx, method, path, code, b):
    """Keep Ctx.snapshots current: a 2xx POST /v1/sandboxes/:id/snapshot adds what it took; a
    DELETE that removed one or found it gone takes it off. On DELETE /v1/sandboxes/:id/snapshots/:s
    only when :id is the sandbox it was taken of: a 404 for another sandbox (an error-contract
    probe) says nothing about the snapshot. DELETE /v1/sandboxes/snapshots/:s names it alone."""
    snaps = getattr(ctx, "snapshots", None)
    if snaps is None:
        return
    route, code = path.split("?")[0].rstrip("/"), int(code or 0)
    if method.upper() == "POST" and 200 <= code < 300 and isinstance(b, dict):
        m = _SNAPSHOT_RE.match(route)
        snap = str(b.get("id") or "")
        if m and snap.startswith("snap_"):
            with _snapshots_lock:
                if all(s[1] != snap for s in snaps):
                    snaps.append((m.group(1), snap, code == 202 or b.get("state") == "in_progress"))
    elif method.upper() == "DELETE" and (200 <= code < 300 or code == 404):
        m = _SNAPSHOT_DELETE_RE.match(route)
        if m:
            box, snap = m.group(1), m.group(2)
            with _snapshots_lock:
                snaps[:] = [s for s in snaps if not (s[1] == snap and (box is None or box == s[0]))]


def delete_snapshots(ctx):
    """Delete every user snapshot the check took and left (Ctx.snapshots), newest first; run_check
    does this before it deletes the check's sandboxes. Returns the captures that answered 202 and
    were not there yet (404), for settle_snapshots once the sandboxes are gone. Never raises; what
    it could not delete is noted."""
    pending = []
    for sid, snap, in_progress in reversed(list(getattr(ctx, "snapshots", None) or ())):
        try:
            code = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}", timeout=60)[0]
            if code == 404 and in_progress:
                pending.append((sid, snap))
            elif code not in (200, 202, 204, 404):
                ctx.note(f"cleanup: snapshot {snap} of {sid} not deleted (HTTP {code})")
        except Exception:  # noqa: BLE001
            ctx.note(f"cleanup failed for snapshot {snap} of {sid}")
    return pending


def settle_snapshots(ctx, pending, settle_s=None):
    """Wait, settle_s in all, for each capture delete_snapshots found unfinished to be listed, and
    delete it. Runs after the sandbox deletes, so a capture that never lands costs them nothing; the
    list and the DELETE route both answer for a deleted sandbox. Never raises."""
    settle_s = SNAPSHOT_SETTLE_S if settle_s is None else settle_s
    end = time.monotonic() + settle_s
    left = list(pending)
    while left:
        for sid, snap in list(left):
            try:
                code, rows, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots", timeout=30)
                if code == 200 and snap in str(rows):
                    code = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}", timeout=60)[0]
                    if code not in (200, 202, 204, 404):
                        ctx.note(f"cleanup: snapshot {snap} of {sid} not deleted (HTTP {code})")
                    left.remove((sid, snap))
            except Exception:  # noqa: BLE001
                ctx.note(f"cleanup failed for snapshot {snap} of {sid}")
                left.remove((sid, snap))
        if not left or time.monotonic() >= end:
            break
        time.sleep(min(2.0, max(0.0, end - time.monotonic())))
    for sid, snap in left:
        ctx.note(f"cleanup: snapshot {snap} of {sid} answered 202 and was not listed within {settle_s:.0f}s")


# Time spent on retried 429 responses and their actual waits, per thread.
# A 429 is the org's rate limit answering, not the platform being slow: on prod the
# synthetic shares a busy workspace's write budget, and two 429s turned a 1.6 s create
# into a "6.8 s TTFC" (2026-10-16). Timings use clock(), which excludes that time;
# the same measured time is reported per check as rate_limited {n, ms}.
_tls = threading.local()


def clock() -> float:
    """time.perf_counter() minus this thread's retried 429 response/wait time."""
    return time.perf_counter() - getattr(_tls, "backoff", 0.0)


class Fail(AssertionError):
    """The platform broke a promise. The message says which, with evidence."""

    category = "contract"


class StateLoss(Fail):
    """A completed probe independently proved missing or changed machine state."""

    category = "state_loss"


class StateProbeIncomplete(Fail):
    """State could not be established; the original oracle must remain intact."""

    category = "state_probe_incomplete"


class StateProbeSlow(Fail):
    """A completed state probe violated latency, not the state-preservation contract."""

    category = "state_probe_latency"


def is_state_loss(result):
    """Structured state evidence only; diagnostic wording/severity is not proof."""
    return (result.get("failure_category") == StateLoss.category
            or (result.get("metrics") or {}).get("state_loss", 0) > 0)


class Skip(Exception):
    """This check does not apply to this target (feature off, no GPU, ...)."""


# What a check can need from its target (Check.needs). Target.lacks() decides each one from the
# target's own configuration, never from an answer the check got, so a refusal on a target that
# has the capability is still a failure.
NEEDS = ("fleet", "compat", "user_token")
USER_TOKEN_SKIP = "needs a user-scoped owner token; this target's key is org-scoped"


@dataclass
class Check:
    id: str
    fn: object
    category: str          # lifecycle | integrity | exec | files | network | env | snapshot | template | archive | concurrency | startkind | ...
    kind: str              # correctness | perf
    cost: str              # light | heavy | destructive
    doc: str = ""
    serial: bool = False   # runs alone after the parallel pass (it loads the host), whatever its cost
    needs: tuple = ()      # target capabilities (NEEDS); the check Skips on a target that lacks one
    requires_meta: tuple = ()  # target meta keys; without every one set the check is not selected at all (giga.py select)


def check(id, category, kind="correctness", cost="light", serial=False, needs=(), requires_meta=()):
    """requires_meta: target meta keys that must all be set for the check to be selected (giga.py select). Unlike
    needs, which Skips, a check without them is not part of the run: for a check that would otherwise fail every run
    of a target until that target is set up for it (db.global_breaker_recovers before the lane's second global-database
    address exists)."""
    needs = tuple(needs)
    requires_meta = tuple(requires_meta)
    unknown = [n for n in needs if n not in NEEDS]
    if unknown:
        raise ValueError(f"check {id}: unknown needs {unknown} (known: {list(NEEDS)})")

    def deco(fn):
        if id in REGISTRY:
            raise ValueError(f"duplicate check id {id}")
        REGISTRY[id] = Check(id=id, fn=fn, category=category, kind=kind, cost=cost, doc=(fn.__doc__ or "").strip(),
                             serial=serial, needs=needs, requires_meta=requires_meta)
        return fn
    return deco


# Targets whose network gives a guest no route back to its own public preview (no hairpin), by name: the PR
# lane's and the preprod gate's load lane (both run `--target lane` or `lane-ns`). Named here so the tree a
# run checks out decides it (the worker's steps.sh and preprod-gate.sh copy in a live targets.json, which is
# not the tree's); a boolean meta.preview_route in targets.json overrides it. Every other target has one.
NO_PREVIEW_ROUTE = frozenset({"lane", "lane-ns"})


@dataclass
class Target:
    """One deployment. The key comes from the environment or a file, never argv."""
    name: str
    api: str
    key: str
    allow: tuple = ("light",)
    template: str = "pt-base"                 # the template light checks create from
    shape: tuple = (1, 1024, 10)              # cpu, ram_mb, disk_gb for light checks
    budget_sandboxes: int = 40                # hard cap per check
    meta: dict = field(default_factory=dict)  # free-form: region, notes, host ssh; capability flags compat/token_scope (lacks())
    run_budget: int | None = None             # hard cap per RUN (giga.py run --max-sandboxes); None = none
    run_created: int = 0
    version: str = ""                         # what GET / said at the start of the run (the run header's sha)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def not_applicable(self, check_id):
        """Why check_id does not apply to this target, or None. meta.not_applicable maps a check id
        to {"reason": str, "while_version": "git:<sha12>" (optional), "class": "bench-env" ...}
        (or a bare reason string). With while_version the entry holds only while GET / reports
        exactly that version: an environment pinned to old code stops hiding the check the moment
        it is upgraded, so nothing stays n/a by accident."""
        ent = (self.meta.get("not_applicable") or {}).get(check_id)
        if not ent:
            return None
        if isinstance(ent, str):
            ent = {"reason": ent}
        pinned = ent.get("while_version")
        if pinned and pinned != self.version:
            return None
        return str(ent.get("reason") or "not applicable on this target") + (f" [while {pinned}]" if pinned else "")

    def preview_route(self) -> bool:
        """Whether a guest here reaches its own sandbox's public preview URL (meta.preview_route, else
        NO_PREVIEW_ROUTE by name; true for any target that says nothing)."""
        declared = self.meta.get("preview_route")
        if isinstance(declared, bool):
            return declared
        return self.name not in NO_PREVIEW_ROUTE

    def lacks(self, needs):
        """Why this target cannot serve a check that needs these capabilities (Check.needs), or None.
          fleet       hosts. budget_sandboxes 0 is how a target says it has none (staging is a control
                      plane with no hosts): every create there already Skips in reserve(), and a
                      volume (a volume-capable host) or a template (built and kept on hosts) needs the
                      same hosts. On a target with a fleet, a 503 "no volume-capable host" still fails.
          compat      the Daytona/E2B compat routes; meta.compat false says they are off here.
          user_token  a user-scoped key of an org owner/admin (/v1/me names its userId). meta.token_scope
                      "org" says the target's key is an org-scoped API key: no user, refused by the
                      user-only and owner/admin routes. Without it a missing userId is a failure."""
        for need in needs:
            if need == "fleet" and (self.budget_sandboxes or 0) <= 0:
                fleet = self.meta.get("fleet")
                return f"needs a fleet; {self.name} has no hosts (budget_sandboxes 0" + (f"; {fleet}" if fleet else "") + ")"
            if need == "compat" and self.meta.get("compat") is False:
                return f"needs the compat layer; {self.name} declares it off (meta.compat false)"
            if need == "user_token" and self.meta.get("token_scope") == "org":
                return USER_TOKEN_SKIP
        return None

    def reserve(self, n=1):
        """Count n sandboxes against the run's budget, or refuse (Skip) without creating anything."""
        with self._lock:
            if self.run_budget is not None and self.run_created + n > self.run_budget:
                raise Skip(f"run budget: {self.run_budget} sandboxes per run on {self.name} ({self.run_created} used)")
            self.run_created += n

    @staticmethod
    def load(name: str) -> "Target":
        """targets.json (path in GIGA_TARGETS, default ./targets.json) holds everything but secrets;
        the key is read from the file named by its "key_file" (mode 600) or the env var named by "key_env"."""
        path = os.environ.get("GIGA_TARGETS", os.path.join(os.path.dirname(__file__), "targets.json"))
        cfg = json.load(open(path))[name]
        key = ""
        if cfg.get("key_file"):
            key = open(os.path.expanduser(cfg["key_file"])).read().strip()
        elif cfg.get("key_env"):
            key = os.environ.get(cfg["key_env"], "")
        if not key:
            raise SystemExit(f"target {name}: no API key (key_file/key_env)")
        return Target(name=name, api=cfg["api"].rstrip("/"), key=key, allow=tuple(cfg.get("allow", ["light"])),
                      template=cfg.get("template", "pt-base"), shape=tuple(cfg.get("shape", [1, 1024, 10])),
                      budget_sandboxes=cfg.get("budget_sandboxes", 40), meta=cfg.get("meta", {}))


def request_guard(ctx):
    """Cleanup/wait overrides belong only to their caller, never to sibling workers."""
    waiting = getattr(_tls, "state_wait", None)
    if waiting is not None and waiting[0] is ctx:
        return waiting[1]
    local = getattr(ctx, "_case_local", None)
    return getattr(local, "guard", None) or getattr(ctx, "_case_guard", None)


def request_timeout(ctx, method, timeout, *, guard=None):
    """Bound one physical attempt; only explicitly prepared case clients admit writes.

    Native fixtures own their admission/guard themselves and leave these hooks unset.
    A narrower per-request guard must also cover the enclosing case's stop/deadline.
    """
    guard = guard if guard is not None else request_guard(ctx)
    if guard is None:
        return timeout
    guard.check()
    from dynamic_cases import Guard
    # Admission is part of the caller's attempt window, not a fresh socket budget.
    parent = guard
    window = min(timeout, parent.request_timeout)
    guard = Guard(min(parent.deadline, time.monotonic() + window),
                  cancel=parent.check, request_timeout=window)
    admission = getattr(ctx, "_case_mutation_admission", None)
    if admission is not None and method.upper() in ("POST", "PUT", "PATCH", "DELETE"):
        started = time.monotonic()
        try:
            admission.admit(guard)
        finally:
            waited = (time.monotonic() - started) * 1000
            ctx.metrics["mutation_admission_wait_ms"] = ctx.metrics.get("mutation_admission_wait_ms", 0) + waited
    # Recompute after admission: queued time cannot enlarge the response budget.
    return guard.timeout(timeout)


def request_pause(ctx, seconds, *, guard=None):
    """Preserve retry waits within the caller's case or lifecycle-wait guard."""
    guard = guard if guard is not None else request_guard(ctx)
    if guard is None:
        time.sleep(seconds)
        return
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        time.sleep(min(0.1, guard.timeout(end - time.monotonic())))
    guard.check()


def _record_rate_limit(ctx, elapsed_ms):
    """Exclude only consumed response/wait time, including an interrupted wait."""
    _tls.backoff = getattr(_tls, "backoff", 0.0) + elapsed_ms / 1000.0
    if hasattr(ctx, "rate_limited"):
        ctx.rate_limited[0] += 1
        ctx.rate_limited[1] += elapsed_ms


class Ctx:
    def __init__(self, target: Target, run_id: str):
        self.t, self.run_id = target, run_id
        self.metrics: dict = {}
        self.timings: dict = {}
        self.calls: list = []        # (METHOD, path, status): what the check exercised, for coverage
        self.notes: list = []
        self.sandboxes: list = []
        self.snapshots: list = []    # (sandbox id, snapshot id, answered 202) taken and not deleted yet (note_snapshot)
        self.created = 0
        self.rate_limited = [0, 0.0]  # 429 answers retried, ms spent on them (back-off + the 429 itself)
        self.reserved = 0            # counted against the run budget by reserve()
        self._creation_lock = threading.Lock()

    # ---- HTTP: what a user's client sees, retries a user's client would do ----
    def req(self, method, path, body=None, timeout=60, retry_503=True, raw=False, retry_429=True, *, _observe=None, _defer_born=False, data=None, headers=None, base_url=None):
        """retry_503=False shows a check the platform's real refusals; a 429 is still retried,
        because the org's rate limit is never the contract under test (a release gate FAILed
        train 3 on a 429 where a 404 was expected, 2026-10-16). Load and concurrency checks,
        which measure refusals, pass retry_429=False.
        Every create is tagged with this run (tag_create), whichever helper sent it.
        _observe is an internal per-call sink for payload-free attempt/wait records;
        records are delivered when each attempt or wait finishes, not at logical completion.
        Allocating fixtures may defer birth notification until independent ownership
        inventory verifies the returned ID; they must then register verified IDs.
        Raw/multipart data and explicit headers use the same attempt observer.
        base_url supports the API-issued Worker storage origin; callers must
        supply that endpoint's authorization, never forward the bearer token."""
        if method.upper() == "POST" and path.split("?")[0].rstrip("/") == "/v1/sandboxes":
            body = tag_create(body, self.run_id)
        extra = {}
        if data is not None or headers is not None or base_url is not None:
            extra = {"data": data, "headers": headers, "base_url": base_url}
        if _observe is None:
            code, b, ms = self._req(method, path, body, timeout, retry_503, raw, retry_429, **extra)
        else:
            code, b, ms = self._req(method, path, body, timeout, retry_503, raw, retry_429, _observe=_observe, **extra)
        self.calls.append((method.upper(), path.split('?')[0], code))
        note_snapshot(self, method, path, code, b)
        if not _defer_born:
            note_born(self, method, path, code, b)
        return code, b, ms

    def _req(self, method, path, body=None, timeout=60, retry_503=True, raw=False, retry_429=True, *, _observe=None, data=None, headers=None, base_url=None):
        if data is not None and body is not None:
            raise ValueError("request accepts JSON body or raw data, not both")
        if data is None:
            data = json.dumps(body).encode() if body is not None else None
        h = {"Content-Type": "application/json", "User-Agent": "giga-eval/1"}
        if base_url is None:
            h["Authorization"] = f"Bearer {self.t.key}"
        h.update(headers or {})
        for attempt in range(6):
            r = urllib.request.Request((base_url or self.t.api) + path, data=data, method=method, headers=h)
            attempt_timeout = request_timeout(self, method, timeout)
            started = time.time() if _observe is not None else None
            t0 = time.perf_counter()
            try:
                with urllib.request.urlopen(r, timeout=attempt_timeout) as resp:
                    payload, code = resp.read(), resp.status
            except urllib.error.HTTPError as e:
                with e:
                    payload, code = e.read(), e.code
            except Exception as e:  # noqa: BLE001 — connection failures are results too
                payload, code = json.dumps({"error": str(e)[:200]}).encode(), 0
            ms = (time.perf_counter() - t0) * 1000.0
            retry = ((code == 429 and retry_429) or (code == 503 and retry_503)) and attempt < 5
            if _observe is not None:
                _observe({"kind": "attempt", "attempt": attempt + 1, "start": started,
                          "end": started + ms / 1000.0, "code": code, "elapsed_ms": ms, "retry": retry})
            if retry:
                pause = min(10.0, 1.5 * (attempt + 1))
                wait_started = time.time() if _observe is not None else None
                wait_clock = time.perf_counter() if code == 429 or _observe is not None else None
                try:
                    request_pause(self, pause)
                finally:
                    if wait_clock is not None:
                        wait_ms = (time.perf_counter() - wait_clock) * 1000.0
                        if code == 429:
                            _record_rate_limit(self, ms + wait_ms)
                        if _observe is not None:
                            _observe({"kind": "wait", "attempt": attempt + 1, "code": code,
                                      "start": wait_started, "end": wait_started + wait_ms / 1000.0,
                                      "requested_ms": pause * 1000.0, "elapsed_ms": wait_ms})
                continue
            if raw:
                return code, payload, ms
            try:
                return code, json.loads(payload or b"null"), ms
            except ValueError:
                return code, {"raw": payload[:300].decode("utf-8", "replace")}, ms
        return code, {"error": "retries exhausted"}, ms

    # ---- sandboxes: always cleaned up, always within budget ----
    def create_body(self, template=None, shape=None, metadata=None, wait=True, **extra):
        """The body create() posts, for a check that sends the create itself."""
        cpu, ram, disk = shape or self.t.shape
        lo = self.t.meta.get("min_shape")  # the target template's own minimum (kortix-twin: 4 vCPU)
        if lo and (template or self.t.template) == self.t.template:
            cpu, ram, disk = max(cpu, lo[0]), max(ram, lo[1]), max(disk, lo[2])
        body = {"template": template or self.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk,
                "metadata": {"giga_run": self.run_id, **(metadata or {})}, **extra}
        if wait:
            body["wait"] = True
        return body

    def create(self, template=None, shape=None, metadata=None, wait=True, **extra):
        self.reserve()
        body = self.create_body(template, shape, metadata, wait, **extra)
        code, b, ms = self.req("POST", "/v1/sandboxes", body, timeout=180)
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"create {body['template']} {body['cpu']}c/{body['ram_mb']}MB -> HTTP {code}: {str(b)[:200]}")
        self.adopt(b["id"])
        if wait and (code == 202 or b.get("wait_timed_out")):
            # The create's wait ran out before the box ran (#1650: 202 + wait_timed_out). A
            # correct client polls the box it names; so do we, and say so in the notes.
            self.note(f"create {b['id']}: 202 wait_timed_out (state {b.get('state')}); polled to running")
            self.wait_state(b["id"], {"running"}, timeout=180)
        return b["id"], ms

    def reserve(self, n=1):
        """Count n sandboxes this check is about to make (create, or a fork/clone the check
        makes itself) against the per-check and per-run budgets; Skip instead of exceeding either."""
        with self._creation_lock:
            if max(self.created, self.reserved) + n > self.t.budget_sandboxes:
                raise Skip(f"budget: {self.t.budget_sandboxes} sandboxes per check on {self.t.name}")
            self.t.reserve(n)
            self.reserved += n

    def adopt(self, sid):
        """A sandbox the check made without create() (fork, clone): cleaned up and counted.
        Call reserve() before making it."""
        with self._creation_lock:
            self.created += 1
            self.sandboxes.append(sid)

    def wait_state(self, sid, states, timeout=300, step=0.25):
        """Observe the requested state within one monotonic, retry-inclusive budget."""
        end = time.monotonic() + timeout
        from dynamic_cases import Guard, Incomplete
        parent = request_guard(self)
        guard = Guard(min(end, parent.deadline) if parent is not None else end,
                      cancel=parent.check if parent is not None else None,
                      request_timeout=min(20, parent.request_timeout) if parent is not None else 20)
        prior = getattr(_tls, "state_wait", None)
        _tls.state_wait = (self, guard)
        last = None
        try:
            while time.monotonic() < end:
                guard.check()
                code, b, _ = self.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
                guard.check()
                if code == 200 and isinstance(b, dict):
                    last = b.get("state")
                    if last in states:
                        return last
                time.sleep(min(step, max(0, guard.deadline - time.monotonic())))
        except Incomplete:
            if parent is not None:
                parent.check()
            if time.monotonic() < end:
                raise
        finally:
            _tls.state_wait = prior
        raise Fail(f"{sid}: state {last!r} after {timeout}s, wanted one of {sorted(states)}")

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        code, b, ms = self.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout_ms},
                               timeout=timeout_ms / 1000 + 30)
        out = (b.get("result") or b) if isinstance(b, dict) else {}
        rc = out.get("exit_code")
        if code != 200:
            raise Fail(f"exec {cmd[:60]!r} -> HTTP {code}: {str(b)[:200]}")
        if check_rc and rc != 0:
            raise Fail(f"exec {cmd[:60]!r} exit {rc}: stdout={str(out.get('stdout'))[:120]!r} stderr={str(out.get('stderr'))[:160]!r}")
        return str(out.get("stdout") or ""), rc, ms

    def delete(self, sid):
        """DELETE the box; returns the status code (200/202/204/404: gone or going)."""
        return self.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60, retry_503=True)[0]

    @contextmanager
    def cleanup_phase(self, *, timeout=None):
        """Temporarily permit bounded teardown in this thread; never delete resources here."""
        make_guard = getattr(self, "_case_cleanup_guard", None)
        local = getattr(self, "_case_local", None)
        prior = getattr(local, "guard", None)
        if make_guard is not None:
            cleanup_guard = make_guard(timeout)
            if prior is not None:
                cleanup_guard.deadline = min(cleanup_guard.deadline, prior.deadline)
                cleanup_guard.cancel = prior.check
            local.guard = cleanup_guard
        try:
            yield
        finally:
            if make_guard is not None:
                local.guard = prior

    # ---- measurement ----
    def time(self, name, ms):
        self.timings.setdefault(name, []).append(round(ms, 1))

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(str(msg)[:300])


def run_check(chk: Check, target: Target, run_id: str, *, deadline=None, stop=None, prepare=None) -> dict:
    ctx = Ctx(target, run_id)
    ctx.check = chk
    ctx.deadline, ctx.stop = deadline, stop
    if prepare is not None:
        prepare(ctx)
    t0 = time.time()
    status, detail, failure_category = "pass", "", None
    na = target.not_applicable(chk.id)
    try:
        if na:  # recorded like a Skip, so reports never count it as a failure or a pass
            raise Skip(f"n/a on {target.name}: {na}")
        lacking = target.lacks(chk.needs) if getattr(chk, "needs", ()) else None
        if lacking:
            raise Skip(lacking)
        chk.fn(ctx)
    except Skip as e:
        status, detail = "skip", str(e)
    except Fail as e:
        status, detail = "fail", str(e)
        failure_category = e.category
    except Exception as e:  # noqa: BLE001
        status, detail = "error", f"{type(e).__name__}: {e} | {traceback.format_exc(limit=3)[-400:]}"
    finally:
        with ctx.cleanup_phase():
            unsettled = delete_snapshots(ctx)  # first: a durable snapshot outlives its sandbox (note_snapshot)
            for sid in ctx.sandboxes:
                try:
                    ctx.delete(sid)
                except Exception:  # noqa: BLE001
                    ctx.note(f"cleanup failed for {sid}")
            settle_snapshots(ctx, unsettled)  # last: never at the cost of the sandbox deletes
        if ctx.created > ctx.reserved:  # forks/clones a check counted by hand (ctx.created += 1)
            with target._lock:
                target.run_created += ctx.created - ctx.reserved
    return {"run": run_id, "target": target.name, "check": chk.id, "category": chk.category, "kind": chk.kind,
            "cost": chk.cost, "status": status, "detail": detail[:1500], "wall_ms": round((time.time() - t0) * 1000),
            "timings": ctx.timings, "metrics": ctx.metrics, "notes": ctx.notes, "sandboxes": ctx.created,
            "calls": sorted({f"{m} {p} {c}" for m, p, c in ctx.calls}),
            "rate_limited": {"n": ctx.rate_limited[0], "ms": round(ctx.rate_limited[1])},
            **({"failure_category": failure_category} if failure_category else {}),
            **({"na": True} if na else {}),
            "ts": time.time()}
