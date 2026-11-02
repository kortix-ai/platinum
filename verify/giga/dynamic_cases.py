"""Deterministic client-oracled cases; definitions are not platform run evidence.

No load is generated here. Run these unchanged alongside independently scheduled
load. Bodies are materialized per case, never retained by the descriptor bank.
OwnedFixture is serial, owns all its guests, and must not be shared by workers.
Cancellation is cooperative between bounded, single-attempt requests; an in-flight
request may take request_timeout seconds. Cleanup has a separate bounded deadline.
Ordinary calls have a 30-second ceiling; lifecycle response windows are explicit
and separately capped by request_timeout (300 seconds by default). Each operation
must fit its response window plus cleanup reserve before it can be dispatched.
Failure receipts retain bounded operation/status/expected-versus-observed proof,
never guest output or server error text. Empty exec streams may be omitted by
the guest's stable JSON contract; missing nonempty streams still fail exactly.
File size is proved from independent inventory and exact response bytes.
Content-Length is checked when present, but valid streamed HTTP framing need
not carry it; X-PT-Mode remains mandatory and is checked independently.
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import secrets
import shlex
import re
import threading
import time
from collections import Counter, deque
from functools import lru_cache

import gutil as g
from checks_deep_files import FileRequestFailure, _http
from checks_wf_files import _metadata_differences, _preflight
from core import Ctx, Fail, Skip, note_born
import dynamic_history
import dynamic_pipeline
import dynamic_transactions

CASE_SET_ID = "underload-500-v1"
ORACLE_VERSION = "dynamic-client-state-v1"
ENCODINGS = ("binary", "utf8", "zeros", "lines")
PATHS = ("plain.bin", "nested/层 one/-λ.bin", ".hidden", "quote' semi; $.bin")
MUTATIONS = ("append", "shrink", "overwrite_middle", "sparse_extend", "rename", "delete_recreate")
JOURNEYS = ("stop_start", "fork", "restore", "clone", "restore_cycle", "clone_cycle")
RESPONSE_WINDOWS = {"create": 180, "snapshot": 240, "fork": 240, "clone": 240,
                    "restore": 240, "stop": 180, "start": 180}
_MUTATION_PAYLOAD = b"\x00append\r\n" + "雪".encode()
_CLONE_DIVERGENCE_PAYLOAD = b"\xffsnapshot\r\n\x00"
WORKFLOWS = {"transactions": dynamic_transactions, "pipeline": dynamic_pipeline, "history": dynamic_history}
_FIXTURE_FAMILIES = {"transactions": "mutations", "pipeline": "execution", "history": "snapshots"}


def fixture_family(family):
    """Serialize related recipes through existing owned workload-group guests."""
    return _FIXTURE_FAMILIES.get(family, family)



def _hash(value):
    return "sha256:" + hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                                ensure_ascii=True).encode()).hexdigest()


def _content_summary(value):
    if isinstance(value, str):
        value = value.encode()
    if isinstance(value, bytes):
        return {"bytes": len(value), "sha256": hashlib.sha256(value).hexdigest()}
    return {"type": type(value).__name__}


def _header_summary(headers):
    result = {}
    for key, pattern in (("content-length", r"[0-9]{1,20}"), ("x-pt-mode", r"[0-7]{1,8}"),
                         ("x-total-bytes", r"[0-9]{1,20}"), ("x-pt-eof", r"true|false"),
                         ("transfer-encoding", r"chunked"), ("content-encoding", r"identity|gzip|br|deflate")):
        value = headers.get(key)
        result[key] = value if value is None or (isinstance(value, str) and re.fullmatch(pattern, value)) else _content_summary(value)
    return result


def _exit_summary(value):
    return value if type(value) is int else {"type": type(value).__name__}


def _error_code(value):
    if isinstance(value, bytes):
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            return None
    code = value.get("code") if isinstance(value, dict) else None
    if code is None:
        return None
    return code if isinstance(code, str) and re.fullmatch(r"[a-z][a-z0-9_]{0,63}", code) else _content_summary(code)


def _descriptor(family, params):
    slot = fixture_family(family)
    oracle = ORACLE_VERSION + "/" + family
    digest = _hash({"oracle_id": oracle, "consumed": _semantic_inputs(family, params)})
    cid = "dynamic." + family + "." + digest[7:27]
    return {"id": cid, "case_id": cid, "feature_id": "execution" if slot == "execution" else
            "snapshots" if slot == "snapshots" else "files", "family": family,
            "oracle_id": oracle, "definition_sha256": digest, "params": params,
            "cost": "heavy", "prerequisites": ["qa_or_isolated_target", "python3", "native_files"] +
            (["stop_start", "fork", "snapshot_restore_clone"] if slot == "snapshots" else
             ["stop_start"] if family == "pipeline" and params["cycle"] else [])}


def catalog():
    """Consumed-input definitions; related recipes share an oracle implementation."""
    rows = []
    for encoding in ENCODINGS:
        for size in (7, 255, 4095, 4097):
            for window in ("first", "last", "middle", "eof", "past_eof", "whole_plus"):
                rows.append(_descriptor("ranges", dict(encoding=encoding, size=size, window=window)))
        for path in PATHS:
            for mutation in MUTATIONS:
                rows.append(_descriptor("mutations", dict(encoding=encoding, path=path, mutation=mutation)))
        for mode in (0o600, 0o640, 0o700, 0o755):
            for sequence in ("chmod", "rename_chmod", "delete_recreate"):
                rows.append(_descriptor("metadata", dict(encoding=encoding, mode=mode, sequence=sequence)))
        for mutation in MUTATIONS:
            for journey in JOURNEYS:
                rows.append(_descriptor("snapshots", dict(encoding=encoding, mutation=mutation, journey=journey)))
    for io in ("empty", "unicode", "crlf", "no_newline", "pipe_boundary", "interleaved"):
        for env in ("empty", "spaces", "unicode", "shell_literal"):
            for exit_code in (0, 1, 2, 42, 126, 255):
                rows.append(_descriptor("execution", dict(io=io, env=env, exit_code=exit_code)))
    for family, module in WORKFLOWS.items():
        rows.extend(_descriptor(family, params) for params in module.parameters())
    return rows


def bank_sha256():
    return _hash([{k: r[k] for k in ("case_id", "oracle_id", "definition_sha256")} for r in catalog()])


def metadata():
    rows = catalog()
    groups = {fixture_family(row["family"]) for row in rows}
    branches = sum(row["family"] == "history" or
                   (row["family"] == "snapshots" and row["params"]["journey"] in ("fork", "clone", "clone_cycle"))
                   for row in rows)
    return {"id": CASE_SET_ID, "case_set_sha256": bank_sha256(), "required_cases": len(rows),
            "families": dict(Counter(row["family"] for row in rows)), "fixture_family_count": len(groups),
            "cumulative_sandbox_budget": len(groups) + branches, "max_active_sandboxes": len(groups) + 1,
            "max_case_logical_bytes": 32768, "max_case_entries": 4,
            "request_timeout_s": 300, "ordinary_request_timeout_s": 30,
            "response_windows_s": dict(RESPONSE_WINDOWS), "per_case_s": 600, "cleanup_s": 120,
            "cost": "heavy", "certified": False}


def _pattern(encoding):
    return {"binary": bytes(range(256)), "utf8": "λ雪🙂é\r\n".encode(),
            "zeros": b"\x00", "lines": b"first\r\nsecond\nlast\x00"}[encoding]


def _bytes(encoding, size):
    pattern = _pattern(encoding)
    return (pattern * ((size + len(pattern) - 1) // len(pattern)))[:size]


@lru_cache(maxsize=256)
def _pattern_digest(pattern, size, offset=0, limit=None):
    """Hash consumed bytes in small chunks; catalog never materializes a body."""
    remaining = max(0, size - offset)
    if limit is not None:
        remaining = min(remaining, limit)
    digest = hashlib.sha256()
    while remaining:
        begin = offset % len(pattern)
        count = min(remaining, len(pattern) - begin)
        digest.update(pattern[begin:begin + count])
        offset += count
        remaining -= count
    return digest.hexdigest()


def _io_spec(params):
    outputs = {"empty": ("", 1, "", 1), "unicode": ("λ雪🙂é", 1, "خطأ\n", 1),
               "crlf": ("a\r\nb\r\n", 1, "e\r\n", 1),
               "no_newline": ("stdout-no-newline", 1, "stderr-no-newline", 1),
               "pipe_boundary": ("O", 8193, "E", 4097),
               "interleaved": ("out0\nout1\n", 1, "err0\nerr1\n", 1)}
    envs = {"empty": "", "spaces": " a b \t", "unicode": "λ雪🙂", "shell_literal": "'$HOME;$(echo unsafe)\\\""}
    return (*outputs[params["io"]], envs[params["env"]])


def _io_values(params):
    stdout, out_count, stderr, err_count, env = _io_spec(params)
    return stdout * out_count, stderr * err_count, env


def _window(size, window):
    return {"first": (0, 1), "last": (size - 1, 1), "middle": (size // 2 - 1, 3),
            "eof": (size, 1), "past_eof": (size + 1, 7), "whole_plus": (0, size + 1)}[window]


def _semantic_inputs(family, params):
    """Runtime-consumed bytes/boundaries/operations, not IDs, labels or seeds."""
    if family in WORKFLOWS:
        return WORKFLOWS[family].semantic_inputs(params)
    if family == "execution":
        stdout, out_count, stderr, err_count, env = _io_spec(params)
        out_size, err_size = len(stdout.encode()) * out_count, len(stderr.encode()) * err_count
        return {"stdout_sha256": _pattern_digest(stdout.encode(), out_size), "stdout_bytes": out_size,
                "stderr_sha256": _pattern_digest(stderr.encode(), err_size), "stderr_bytes": err_size,
                "env_value": env, "exit_code": params["exit_code"],
                "operations": ["write_stdout", "write_stderr", "write_env_stdout", "exit"]}
    size = params.get("size", 4097)
    pattern = _pattern(params["encoding"])
    value = {"payload_sha256": _pattern_digest(pattern, size), "size": size,
             "path": params.get("path", "plain.bin"), "mode": params.get("mode", 0o640)}
    if family == "ranges":
        offset, limit = _window(size, params["window"])
        value.update(operations=["write", "inventory", "read_all", "range"], offset=offset, limit=limit,
                     expected_range_sha256=_pattern_digest(pattern, size, offset, limit))
    elif family == "mutations":
        value["operations"] = ["write", "verify", _mutation_spec(params["mutation"]), "verify"]
    elif family == "metadata":
        sequence = {"chmod": [], "rename_chmod": [_mutation_spec("rename")],
                    "delete_recreate": [_mutation_spec("delete_recreate")]}[params["sequence"]]
        value["operations"] = ["write_0600", "verify", *sequence, {"chmod": params["mode"]}, "verify"]
    else:
        prefix = ["write", "verify"]
        if params["journey"] in ("clone", "clone_cycle"):
            prefix += ["snapshot", _mutation_spec("overwrite_middle", payload=_CLONE_DIVERGENCE_PAYLOAD)]
        value["operations"] = [*prefix, params["journey"],
                               _mutation_spec(params["mutation"]), "verify_isolation"]
    return value


def _mutation_spec(mutation, *, payload=_MUTATION_PAYLOAD):
    suffix = payload.hex()
    return {"append": {"append_hex": suffix}, "shrink": {"truncate": 0},
            "overwrite_middle": {"offset": 3, "write_hex": suffix},
            "sparse_extend": {"gap_zeros": 4097, "write_hex": "5a"},
            "rename": {"rename_suffix": ".renamed"},
            "delete_recreate": {"unlink": True, "create_exclusive_hex": suffix, "mode": 0o600}}[mutation]


def semantic_definition(descriptor):
    """Expose the canonical consumed-input proof without descriptor labels/IDs."""
    return {"oracle_id": descriptor["oracle_id"],
            "consumed": _semantic_inputs(descriptor["family"], descriptor["params"])}


class Incomplete(Exception):
    def __init__(self, category, *, evidence=None):
        self.category = category
        self.evidence = evidence


class Mismatch(Fail):
    def __init__(self, category, *, operation=None, expected=None, observed=None):
        super().__init__(category)
        self.category = category
        self.evidence = {"operation": operation or category, "expected": expected, "observed": observed}


class Guard:
    def __init__(self, deadline, cancel=None, request_timeout=30):
        self.deadline, self.cancel, self.request_timeout = deadline, cancel, request_timeout

    def check(self):
        if self.cancel is not None and (self.cancel() if callable(self.cancel) else self.cancel.is_set()):
            raise Incomplete("cancelled")
        if time.monotonic() >= self.deadline:
            raise Incomplete("deadline")

    def timeout(self, requested=30):
        self.check()
        return max(0.001, min(requested, self.request_timeout, self.deadline - time.monotonic()))

    def pause(self):
        time.sleep(min(0.1, self.timeout()))


class MutationAdmission:
    """FIFO mutation spacing without reserving future slots for stopped work."""
    def __init__(self, rate_per_s):
        if not math.isfinite(rate_per_s) or rate_per_s <= 0:
            raise ValueError("mutation admission rate must be finite and positive")
        self.interval = 1 / rate_per_s
        self.lock = threading.Lock()
        self.next_at = 0
        self._waiters = deque()

    def admit(self, guard, *, reserve_s=0):
        started = time.monotonic()
        guard.check()
        ticket = object()
        with self.lock:
            self._waiters.append(ticket)
        try:
            while True:
                guard.check()
                with self.lock:
                    guard.check()
                    now = time.monotonic()
                    remaining = self.next_at - now
                    if self._waiters[0] is ticket and remaining <= 0:
                        if reserve_s and guard.deadline - now < reserve_s:
                            raise Incomplete("operation_budget")
                        self._waiters.popleft()
                        ticket = None
                        self.next_at = now + self.interval
                        return now - started
                    delay = remaining if remaining > 0 else self.interval
                # Waiting never holds the shared lock or extends a caller's
                # deadline. Only the head can consume the next real grant.
                time.sleep(min(0.1, delay, guard.timeout(delay)))
        finally:
            if ticket is not None:
                with self.lock:
                    self._waiters.remove(ticket)


class _BoundCtx:
    """Keep core ownership/accounting, but never inherit unbounded retry sleeps."""
    def __init__(self, fixture, guard):
        self.fixture, self.guard = fixture, guard

    def __getattr__(self, name):
        return getattr(self.fixture.ctx, name)

    def __setattr__(self, name, value):
        if name in ("fixture", "guard"):
            object.__setattr__(self, name, value)
        else:
            setattr(self.fixture.ctx, name, value)

    def req(self, method, path, body=None, timeout=30, **kwargs):
        operation = self.fixture.operation_kind(method, path)
        if operation:
            window = min(RESPONSE_WINDOWS[operation], self.guard.request_timeout)
            self.guard.check()
            if self.guard.deadline - time.monotonic() < window + self.fixture.cleanup_s:
                raise Incomplete("operation_budget")
            timeout = window
        else:
            timeout = min(timeout, 30)
        pending, body = self.fixture.begin_operation(operation, path, body)
        started = time.monotonic()
        dispatched = False
        elapsed = None
        try:
            waited = self.fixture.admit_mutation(
                method, reserve_s=timeout + self.fixture.cleanup_s if operation else 0)
            if operation and self.guard.deadline - time.monotonic() < timeout + self.fixture.cleanup_s:
                raise Incomplete("operation_budget")
            bounded_timeout = self.guard.timeout(timeout)
            if pending is not None:
                pending["started"] = time.monotonic()
                pending["drain_until"] = pending["started"] + RESPONSE_WINDOWS[operation]
            self.fixture.executed = dispatched = True
            try:
                deferred = {"_defer_born": True} if operation in ("create", "snapshot", "fork", "clone", "restore") else {}
                code, value, _ = self.fixture.ctx.req(method, path, body,
                    timeout=bounded_timeout, retry_503=False, retry_429=False, **deferred)
            except Exception:
                elapsed = (time.monotonic() - started) * 1000
                self.fixture.finish_operation(pending, 0, None)
                self.fixture.observe({"kind": "json", "method": method, "status": 0,
                                      "elapsed_ms": elapsed,
                                      "mutation_admission_wait_ms": waited * 1000,
                                      "response_window_s": bounded_timeout})
                if pending is None and method == "POST":
                    self.fixture.uncertain_mutation(path, operation or "exec")
                raise
            elapsed = (time.monotonic() - started) * 1000
            self.fixture.observe({"kind": "json", "operation": operation or path.split("?")[0].rsplit("/", 1)[-1],
                                  "method": method, "status": code, "elapsed_ms": elapsed,
                                  "mutation_admission_wait_ms": waited * 1000,
                                  "response_window_s": bounded_timeout, "response_sha256": _hash(value),
                                  "api_code": _error_code(value) if code >= 400 else None})
            self.fixture.finish_operation(pending, code, value)
            if pending is not None and pending in self.fixture.pending and 200 <= code < 300:
                self.fixture.validate_response(pending)
            elif pending is None and method == "POST" and (code == 0 or code >= 500):
                self.fixture.uncertain_mutation(path, operation or "exec")
            # Complete responses must reach their oracle even if cancellation arrived
            # in flight. The next dispatch and final case guard still forbid success.
            if code == 0:
                raise Incomplete("transport")
            return code, value, elapsed
        finally:
            if not dispatched and pending in self.fixture.pending:
                self.fixture.pending.remove(pending)  # Admission stopped before any HTTP mutation.
            if elapsed is None:
                elapsed = (time.monotonic() - started) * 1000
            self.fixture.metrics["request_elapsed_ms"] = self.fixture.metrics.get("request_elapsed_ms", 0) + elapsed

    def create(self, template=None, shape=None, metadata=None):
        ctx = self.fixture.ctx
        ctx.reserve()
        template = template or ctx.t.template
        cpu, ram, disk = shape or ctx.t.shape
        minimum = ctx.t.meta.get("min_shape")
        if minimum and template == ctx.t.template:
            cpu, ram, disk = max(cpu, minimum[0]), max(ram, minimum[1]), max(disk, minimum[2])
        body = {"template": template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "wait": False,
                "metadata": {"giga_run": ctx.run_id, **(metadata or {})}}
        code, value, ms = self.req("POST", "/v1/sandboxes", body)
        if code not in (200, 201, 202) or not isinstance(value, dict) or value.get("id") not in self.fixture.owned:
            raise Mismatch("create_contract", operation="create", expected={"http": [200, 201, 202], "owned_id": True},
                           observed={"http": code, "owned_id": isinstance(value, dict) and value.get("id") in self.fixture.owned})
        return value["id"], ms

    def exec(self, sid, cmd, timeout_ms=30000, check_rc=True):
        timeout_ms = max(1, int(min(timeout_ms, self.guard.timeout() * 1000)))
        try:
            return Ctx.exec(self, sid, cmd, timeout_ms=timeout_ms, check_rc=check_rc)
        except Fail:
            last = self.fixture.events[-1] if self.fixture.events else {}
            raise Mismatch("exec_contract", operation="exec", expected={"http": 200, "zero_exit_required": check_rc},
                           observed={"http": last.get("status"), "code": last.get("api_code"),
                                     "response_sha256": last.get("response_sha256")}) from None

    def wait_state(self, sid, states, timeout=180, **kwargs):
        end = min(self.guard.deadline, time.monotonic() + timeout)
        while True:
            code, body, _ = self.req("GET", f"/v1/sandboxes/{sid}")
            if code != 200:
                raise Mismatch("state_http", operation="state", expected={"http": 200},
                               observed={"http": code, "code": _error_code(body)})
            if code == 200 and isinstance(body, dict) and body.get("state") in states:
                return body["state"]
            if time.monotonic() >= end:
                raise Incomplete("state_wait")
            self.guard.pause()


class OwnedFixture:
    """At most five reusable workload-group guests and one temporary branch.

    Full-bank create cost is declared by metadata(); target budgets are never
    silently raised. close() must be called even on errors.
    """
    def __init__(self, ctx, *, request_timeout=300, cleanup_s=120, mutation_admission=None):
        self.ctx = ctx
        self.request_timeout, self.cleanup_s = request_timeout, cleanup_s
        self.mutation_admission = mutation_admission
        self.slots, self.owned, self.snapshots = {}, [], []
        self.root = "/root/giga-dynamic-" + secrets.token_hex(12)
        self.events, self.metrics = [], {}
        self.executed, self.closed = False, False
        self.guard = None
        self.active_case = False
        self.pending = []
        self.operation_serial = 0
        self.owner_token = secrets.token_hex(10)
        self.reconciling = False
        self.quarantined = False
        self.identity_failure = None

    def observe(self, value):
        self.events.append(value)
        self.metrics["operations"] = self.metrics.get("operations", 0) + 1

    def admit_mutation(self, method, *, reserve_s=0):
        if self.mutation_admission is None or method not in ("POST", "PUT", "PATCH", "DELETE"):
            return 0
        started = time.monotonic()
        try:
            self.mutation_admission.admit(self.guard, reserve_s=reserve_s)
        finally:
            waited = time.monotonic() - started
            self.metrics["mutation_admission_wait_ms"] = self.metrics.get("mutation_admission_wait_ms", 0) + waited * 1000
        return waited


    @staticmethod
    def operation_kind(method, path):
        if method != "POST":
            return None
        path = path.split("?")[0].rstrip("/")
        if path == "/v1/sandboxes":
            return "create"
        operation = path.rsplit("/", 1)[-1]
        return operation if operation in RESPONSE_WINDOWS else None

    def sandbox_rows(self):
        rows, offset, seen = [], 0, set()
        while True:
            code, page, _ = self.bound.req("GET", f"/v1/sandboxes?paginated=true&limit=200&offset={offset}")
            if (code != 200 or not isinstance(page, dict) or not isinstance(page.get("rows"), list)
                    or type(page.get("has_more")) is not bool or type(page.get("total")) is not int
                    or page.get("offset") != offset or page["total"] < 0):
                raise Incomplete("ownership_inventory", evidence={
                    "operation": "sandbox_inventory", "expected": {"paginated_rows": True, "offset": offset},
                    "observed": {"http": code, "reason": "page_contract", "body_type": type(page).__name__,
                                 "rows_type": type(page.get("rows")).__name__ if isinstance(page, dict) else None,
                                 "total_type": type(page.get("total")).__name__ if isinstance(page, dict) else None,
                                 "has_more_type": type(page.get("has_more")).__name__ if isinstance(page, dict) else None}})
            regions = page.get("regions", {})
            if not isinstance(regions, dict) or regions.get("unavailable"):
                raise Incomplete("ownership_inventory_regions", evidence={
                    "operation": "sandbox_inventory", "expected": {"all_regions_available": True},
                    "observed": {"http": code, "reason": "unavailable_regions",
                                 "unavailable_count": len(regions["unavailable"])
                                     if isinstance(regions, dict) and isinstance(regions.get("unavailable"), list) else None}})
            for row in page["rows"]:
                if not isinstance(row, dict) or not isinstance(row.get("id"), str) or row["id"] in seen:
                    raise Incomplete("ownership_inventory", evidence={
                        "operation": "sandbox_inventory", "expected": {"unique_string_ids": True},
                        "observed": {"http": code, "reason": "duplicate_id" if isinstance(row, dict)
                                     and isinstance(row.get("id"), str) and row["id"] in seen else "row_contract",
                                     "rows_seen": len(rows)}})
                seen.add(row["id"])
                rows.append(row)
            offset += len(page["rows"])
            if not page["has_more"]:
                if offset != page["total"]:
                    raise Incomplete("ownership_inventory", evidence={
                        "operation": "sandbox_inventory", "expected": {"rows_seen_matches_total": True},
                        "observed": {"http": code, "reason": "total_mismatch", "rows_seen": offset,
                                     "reported_total": page["total"], "has_more": False}})
                return rows
            if not page["rows"] or offset > 10000:
                raise Incomplete("ownership_inventory", evidence={
                    "operation": "sandbox_inventory", "expected": {"bounded_progress": True},
                    "observed": {"http": code, "reason": "nonprogressing_page" if not page["rows"] else "scan_limit",
                                 "rows_seen": offset, "page_rows": len(page["rows"]), "has_more": True}})

    def snapshot_ids(self, sid):
        code, rows, _ = self.bound.req("GET", f"/v1/sandboxes/{sid}/snapshots")
        if code != 200 or not isinstance(rows, list):
            raise Incomplete("ownership_snapshot_inventory")
        ids = set()
        for row in rows:
            if (not isinstance(row, dict) or not isinstance(row.get("id"), str)
                    or not row["id"].startswith("snap_") or row.get("sandboxId") != sid or row["id"] in ids):
                raise Incomplete("ownership_snapshot_inventory")
            ids.add(row["id"])
        return ids


    def begin_operation(self, operation, path, body):
        if operation not in ("create", "snapshot", "fork", "clone") or self.reconciling:
            return None, body
        self.operation_serial += 1
        source = None if operation == "create" else path.split("/")[3]
        pending = {"kind": operation, "path": path, "source": source, "known_id": None,
                   "known_snapshot": None, "serial": self.operation_serial,
                   "requested_snapshot": (body or {}).get("snapshot_id")}
        if operation == "create":
            name = f"giga-dyn-{self.owner_token}-{self.operation_serial}"
            pending["name"] = name
            body = {**(body or {}), "name": name, "metadata": {**(body or {}).get("metadata", {}),
                    "dynamic_owner": self.owner_token, "dynamic_operation": self.operation_serial}}
        elif source not in self.owned:
            raise Incomplete("operation_ownership")
        pending["before_ids"] = {row["id"] for row in self.sandbox_rows()} if operation != "snapshot" else set()
        pending["before_snapshots"] = self.snapshot_ids(source) if operation in ("snapshot", "fork") else set()
        pending["started"] = time.monotonic()
        pending["drain_until"] = pending["started"] + RESPONSE_WINDOWS[operation]
        self.pending.append(pending)
        return pending, body

    def finish_operation(self, pending, code, value):
        if pending is None:
            return
        pending["response_code"] = code
        pending["known_id"] = value.get("id") if isinstance(value, dict) else None
        pending["known_snapshot"] = value.get("snapshot_id") if isinstance(value, dict) else None
        if (code in (400, 401, 402, 403, 404, 405, 409, 422, 429)
                and pending["known_id"] is None and pending["known_snapshot"] is None):
            self.pending.remove(pending)
        elif not 200 <= code < 300:
            self.quarantined = True

    def uncertain_mutation(self, path, kind):
        parts = path.split("?")[0].split("/")
        source = parts[3] if len(parts) > 3 else None
        if source not in self.owned:
            return
        now = time.monotonic()
        self.quarantined = True
        self.pending.append({"kind": "mutation:" + kind, "path": path, "source": source,
                             "started": now, "drain_until": now + RESPONSE_WINDOWS.get(kind, 30),
                             "known_id": None, "response_code": 0})

    def adopt_verified(self, pending, row):
        """Only a unique complete-inventory ownership match can reach this method."""
        sid = row["id"]
        if not sid.startswith("sbx_") or sid == pending["source"] or sid in pending["before_ids"]:
            raise Incomplete("ownership_identity")
        if sid not in self.owned:
            self.owned.append(sid)
            self.ctx.adopt(sid)
            note_born(self.ctx, "POST", pending["path"], 200, {"id": sid})

    def recover_operation(self, pending):
        """Inspect real inventories, never trust the response's claimed identity."""
        kind, source = pending["kind"], pending["source"]
        if kind.startswith("mutation:"):
            return None
        new_snapshots = self.snapshot_ids(source) - pending["before_snapshots"] if kind in ("snapshot", "fork") else set()
        if len(new_snapshots) == 1:
            snap = next(iter(new_snapshots))
            if not snap.startswith("snap_"):
                raise Incomplete("ownership_snapshot_identity")
            if (source, snap) not in self.snapshots:
                self.snapshots.append((source, snap))
        if kind == "snapshot":
            if len(new_snapshots) != 1:
                return None
            actual = next(iter(new_snapshots))
            if pending.get("known_id") is not None and pending["known_id"] != actual:
                self.identity_failure = "ownership_response_identity"
            return actual if pending.get("response_code") in (200, 202) else None
        rows = self.sandbox_rows()
        if kind == "create":
            matches = [row for row in rows if row["id"] not in pending["before_ids"]
                       and row.get("name") == pending["name"] and isinstance(row.get("metadata"), dict)
                       and row["metadata"].get("dynamic_owner") == self.owner_token
                       and row["metadata"].get("dynamic_operation") == pending["serial"]
                       and row["metadata"].get("giga_run") == self.ctx.run_id]
        else:
            key = "forkedFrom" if kind == "fork" else "clonedFrom"
            matches = [row for row in rows if row["id"] not in pending["before_ids"]
                       and isinstance(row.get("metadata"), dict) and row["metadata"].get(key) == source]
        if len(matches) != 1:
            return None
        row = matches[0]
        self.adopt_verified(pending, row)
        actual = row["id"]
        if pending.get("known_id") is not None and pending["known_id"] != actual:
            self.identity_failure = "ownership_response_identity"
        if kind == "fork":
            if len(new_snapshots) != 1:
                return None
            snap = next(iter(new_snapshots))
            if row.get("metadata", {}).get("snapshotId") != snap or (
                    pending.get("known_snapshot") is not None and pending["known_snapshot"] != snap):
                self.identity_failure = "snapshot_response_identity"
        elif kind == "clone":
            expected = pending["requested_snapshot"]
            if row.get("metadata", {}).get("snapshotId") != expected or (
                    pending.get("known_snapshot") is not None and pending["known_snapshot"] != expected):
                self.identity_failure = "snapshot_response_identity"
        return actual

    def validate_response(self, pending):
        claimed = pending.get("known_id")
        before = pending["before_snapshots"] if pending["kind"] == "snapshot" else pending["before_ids"]
        prefix = "snap_" if pending["kind"] == "snapshot" else "sbx_"
        if not isinstance(claimed, str) or not claimed.startswith(prefix) or claimed in before:
            self.identity_failure = "ownership_response_identity"
            self.quarantined = True
            raise Mismatch(self.identity_failure)
        if pending["kind"] in ("fork", "clone") and (
                not isinstance(pending.get("known_snapshot"), str)
                or not pending["known_snapshot"].startswith("snap_")):
            self.identity_failure = "snapshot_response_identity"
            self.quarantined = True
            raise Mismatch(self.identity_failure)
        while True:
            actual = self.recover_operation(pending)
            if actual is not None:
                self.pending.remove(pending)
                if self.identity_failure:
                    self.quarantined = True
                    raise Mismatch(self.identity_failure)
                return
            self.guard.pause()

    def reconcile(self):
        """Discover committed ownership; unobservable in-flight mutations stay pending.

        A lost snapshot response cannot prove the HTTP handler finished its
        possible post-completion upsert, even when its owned row is discovered.
        """
        self.reconciling = True
        try:
            sweep_end = min(self.guard.deadline, time.monotonic() + self.cleanup_s / 2)
            while self.pending:
                for pending in list(self.pending):
                    if self.recover_operation(pending) is not None:
                        self.pending.remove(pending)
                if self.pending:
                    self.guard.check()
                    next_drain = min(item["drain_until"] for item in self.pending)
                    stop = min(next_drain, sweep_end)
                    if time.monotonic() >= stop:
                        break
                    time.sleep(min(0.5, self.guard.timeout(), stop - time.monotonic()))
        finally:
            self.reconciling = False

    @property
    def bound(self):
        return _BoundCtx(self, self.guard)

    def preflight(self):
        _preflight(self.ctx)
        if "heavy" not in self.ctx.t.allow:
            raise Skip("dynamic cases require explicit heavy cost permission")
        if self.closed:
            raise Incomplete("fixture_closed")
        if self.quarantined:
            raise Incomplete("fixture_quarantined")
        if self.pending:
            raise Incomplete("pending_operation")

    def guest(self, sid, source):
        out, rc, _ = self.bound.exec(sid, "python3 -c " + shlex.quote(source), check_rc=False)
        if rc != 0:
            raise Incomplete("guest_execution")
        try:
            value = json.loads(out)
        except (TypeError, ValueError):
            raise Incomplete("guest_evidence") from None
        return value

    def slot(self, family):
        if family not in self.slots:
            if len(self.owned) >= 6:
                raise Incomplete("active_quota")
            sid, _ = self.bound.create(template=self.ctx.t.meta.get("proc_template") or None,
                                       shape=(1, 1024, 10), metadata={"dynamic_family": family})
            self.bound.wait_state(sid, {"running"})
            if self.guest(sid, "import json; print(json.dumps({'python':3}))") != {"python": 3}:
                raise Incomplete("python3_required")
            self.slots[family] = sid
        return self.slots[family]

    def raw(self, sid, method, suffix, data=None):
        started = time.monotonic()
        try:
            waited = self.admit_mutation(method)
            bounded_timeout = self.guard.timeout()
            self.executed = True
            try:
                code, body, headers, _ = _http(self.ctx, method, f"/v1/sandboxes/{sid}/files{suffix}",
                    data=data, headers={"Content-Type": "application/octet-stream"},
                    timeout=bounded_timeout, attempts=1, raise_transport=True)
            except FileRequestFailure:
                if method != "GET":
                    self.uncertain_mutation(f"/v1/sandboxes/{sid}/files", "file_write")
                raise
            if method != "GET" and (code == 0 or code >= 500):
                self.uncertain_mutation(f"/v1/sandboxes/{sid}/files", "file_write")
            self.observe({"kind": "files", "operation": "write" if method == "PUT" else
                          "range" if "&offset=" in suffix else "read_all", "method": method, "status": code,
                          "elapsed_ms": (time.monotonic() - started) * 1000,
                          "mutation_admission_wait_ms": waited * 1000, "response_window_s": bounded_timeout,
                          "body_sha256": hashlib.sha256(body).hexdigest(),
                          "headers": _header_summary(headers), "api_code": _error_code(body) if code >= 400 else None})
            # Compare complete bytes/headers before cancellation can hide a mismatch.
            # Pre-dispatch and final case guards still keep interrupted work unproven.
            return code, body, headers
        finally:
            elapsed = (time.monotonic() - started) * 1000
            self.metrics["request_elapsed_ms"] = self.metrics.get("request_elapsed_ms", 0) + elapsed

    def put(self, sid, path, data, mode=0o640):
        code, body, _ = self.raw(sid, "PUT", "?path=" + g.q(path) + f"&mode={mode:04o}", data)
        if code != 200:
            raise Mismatch("file_write_contract", operation="write", expected={"http": 200, "bytes": len(data), "mode": mode},
                           observed={"http": code, "code": _error_code(body), "response": _content_summary(body)})

    def reset(self, sid):
        return self.guest(sid, "import json,os,shutil\n" + f"root={self.root!r}\n"
                          "if os.path.lexists(root): shutil.rmtree(root)\n"
                          "os.mkdir(root,0o750); os.chmod(root,0o750)\nprint(json.dumps(True))")

    def verify(self, sid, manifest):
        actual = self.guest(sid, "import json,os,stat\n" + f"root={self.root!r}\n" +
            "entries={}\nfor directory,dirs,files in os.walk(root):\n"
            " for name in ['']+dirs+files:\n"
            "  path=os.path.join(directory,name) if name else directory\n"
            "  rel=os.path.relpath(path,root); rel='' if rel=='.' else rel\n"
            "  st=os.lstat(path)\n"
            "  entries[rel]={'kind':'dir' if stat.S_ISDIR(st.st_mode) else 'file' if stat.S_ISREG(st.st_mode) else 'other',"
            "'mode':stat.S_IMODE(st.st_mode),'size':st.st_size}\n"
            "  if len(entries)>4: raise RuntimeError('inventory quota')\n"
            "print(json.dumps(entries))")
        self.observe({"kind": "inventory", "sha256": _hash(actual)})
        if _metadata_differences(manifest, actual):
            expected = {rel: {k: entry[k] for k in ("kind", "mode")} |
                        ({"size": len(entry["data"])} if entry["kind"] == "file" else {})
                        for rel, entry in manifest.items()}
            observed = {"inventory_sha256": _hash(actual),
                        "entries": len(actual) if isinstance(actual, dict) else None, "expected_paths": {}}
            for rel, entry in expected.items():
                metadata = actual.get(rel) if isinstance(actual, dict) else None
                summary = None
                if isinstance(metadata, dict):
                    summary = {}
                    for key in entry:
                        value = metadata.get(key)
                        if key == "kind":
                            summary[key] = value if value in ("dir", "file", "other") else _content_summary(value)
                        else:
                            summary[key] = _exit_summary(value)
                observed["expected_paths"][rel] = summary
            raise Mismatch("metadata_or_inventory", operation="inventory", expected=expected, observed=observed)
        verified = 0
        for rel, entry in manifest.items():
            if entry["kind"] != "file":
                continue
            code, body, headers = self.raw(sid, "GET", "?path=" + g.q(self.root + "/" + rel))
            if code != 200 or body != entry["data"]:
                raise Mismatch("file_bytes", operation="read_all", expected={"http": 200, "body": _content_summary(entry["data"])},
                               observed={"http": code, "code": _error_code(body) if code >= 400 else None,
                                         "body": _content_summary(body), "headers": _header_summary(headers)})
            if (headers.get("content-length") not in (None, str(len(entry["data"])))
                    or headers.get("x-pt-mode") != f"{entry['mode']:o}"):
                raise Mismatch("file_headers", operation="read_all",
                               expected={"content-length_if_present": str(len(entry["data"])), "x-pt-mode": f"{entry['mode']:o}"},
                               observed={"http": code, "headers": _header_summary(headers)})
            verified += len(body)
        self.metrics["verified_bytes"] = self.metrics.get("verified_bytes", 0) + verified
        self.metrics["verified_checkpoints"] = self.metrics.get("verified_checkpoints", 0) + 1

    def cycle(self, sid):
        code, body, _ = self.bound.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {})
        if code not in (200, 202):
            raise Mismatch("stop_contract", operation="stop", expected={"http": [200, 202]},
                           observed={"http": code, "code": _error_code(body)})
        self.bound.wait_state(sid, {"stopped"})
        code, body, _ = self.bound.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {})
        if code not in (200, 202):
            raise Mismatch("start_contract", operation="start", expected={"http": [200, 202]},
                           observed={"http": code, "code": _error_code(body)})
        self.bound.wait_state(sid, {"running"})

    def snapshot(self, sid):
        code, body, _ = self.bound.req("POST", f"/v1/sandboxes/{sid}/snapshot", {})
        snap = body.get("id") if isinstance(body, dict) else None
        if code not in (200, 202) or (sid, snap) not in self.snapshots:
            raise Mismatch("snapshot_contract", operation="snapshot", expected={"http": [200, 202], "owned_snapshot": True},
                           observed={"http": code, "code": _error_code(body), "owned_snapshot": (sid, snap) in self.snapshots})
        return snap  # Bound response validation already proved this new source-scoped row is listed.

    def branch(self, sid, operation, snap=None):
        if len(self.owned) >= 6:
            raise Incomplete("active_quota")
        self.ctx.reserve()
        code, body, _ = self.bound.req("POST", f"/v1/sandboxes/{sid}/{operation}",
                                     {"snapshot_id": snap} if snap else {})
        child = body.get("id") if isinstance(body, dict) else None
        if code not in (200, 201, 202) or child not in self.owned or child == sid:
            raise Mismatch("branch_contract", operation=operation, expected={"http": [200, 201, 202], "distinct_owned_child": True},
                           observed={"http": code, "code": _error_code(body), "distinct_owned_child": child in self.owned and child != sid})
        if snap and body.get("snapshot_id") != snap:
            raise Mismatch("named_snapshot_identity", operation=operation, expected={"requested_snapshot": True},
                           observed={"requested_snapshot": False})
        self.bound.wait_state(child, {"running"})
        return child

    def restore(self, sid, snap):
        code, body, _ = self.bound.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": snap})
        if code in (200, 202) and isinstance(body, dict) and body.get("id") != sid:
            self.uncertain_mutation(f"/v1/sandboxes/{sid}/restore", "restore")
            self.identity_failure = "ownership_response_identity"
            raise Mismatch(self.identity_failure, operation="restore", expected={"source_identity": True},
                           observed={"http": code, "source_identity": False})
        if code not in (200, 202) or not isinstance(body, dict) or body.get("snapshot_id") != snap:
            raise Mismatch("restore_contract", operation="restore", expected={"http": [200, 202], "requested_snapshot": True},
                           observed={"http": code, "code": _error_code(body),
                                     "requested_snapshot": isinstance(body, dict) and body.get("snapshot_id") == snap})
        self.bound.wait_state(sid, {"running"})

    def cleanup(self, *, boxes=(), snapshots=(), roots=()):
        """Attempt every owned resource; never touch pre-existing context resources."""
        prior = self.guard
        self.guard = Guard(time.monotonic() + self.cleanup_s, request_timeout=self.request_timeout)
        failures = []
        try:
            known_before = set(self.owned)
            try:
                self.reconcile()
            except Exception:
                failures.append("ownership_reconciliation")
            if self.pending:
                failures.append("pending_operation")
            boxes = list(dict.fromkeys([*boxes, *[sid for sid in self.owned if sid not in known_before]]))
            snapshots = list(dict.fromkeys([*snapshots, *self.snapshots]))
            for sid, snap in list(reversed(snapshots)):
                try:
                    code, _, _ = self.bound.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")
                    if code not in (200, 202, 204, 404):
                        raise Incomplete("cleanup_snapshot")
                    while True:
                        if snap not in self.snapshot_ids(sid):
                            break
                        self.guard.pause()
                    self.snapshots.remove((sid, snap))
                except Exception:
                    failures.append("snapshot")
            for sid in roots:
                try:
                    ok = self.guest(sid, "import json,os,shutil\n" + f"root={self.root!r}\n"
                        "if os.path.lexists(root): shutil.rmtree(root)\nprint(json.dumps(not os.path.lexists(root)))")
                    if ok is not True:
                        raise Incomplete("cleanup_root")
                except Exception:
                    failures.append("root")
            for sid in list(reversed(boxes)):
                if sid not in self.owned:
                    failures.append("ownership")
                    continue
                try:
                    code, _, _ = self.bound.req("DELETE", f"/v1/sandboxes/{sid}")
                    if code not in (200, 202, 204, 404):
                        raise Incomplete("cleanup_box")
                    while True:
                        code, _, _ = self.bound.req("GET", f"/v1/sandboxes/{sid}")
                        if code == 404:
                            break
                        if code != 200:
                            raise Incomplete("cleanup_box")
                        self.guard.pause()
                    self.owned.remove(sid)
                    if sid in self.ctx.sandboxes:
                        self.ctx.sandboxes.remove(sid)
                except Exception:
                    failures.append("sandbox")
        finally:
            self.guard = prior
        return {"status": "error" if failures else "pass", "failure_categories": failures,
                "remaining_sandboxes": len(self.owned), "remaining_snapshots": len(self.snapshots),
                "quarantined": self.quarantined,
                "pending_operations": [{"kind": op["kind"], "source_sandbox_id": op["source"],
                    "owned_name": op.get("name"), "response_code": op.get("response_code"),
                    "age_s": max(0, time.monotonic() - op["started"]),
                    "drain_remaining_s": max(0, op["drain_until"] - time.monotonic())} for op in self.pending]}

    def close(self):
        self.closed = True
        return self.cleanup(boxes=list(self.owned), snapshots=list(self.snapshots))


def _seed(fixture, sid, encoding, path="plain.bin", size=4097, mode=0o640):
    data = _bytes(encoding, size)
    manifest = {"": {"kind": "dir", "mode": 0o750}}
    if "/" in path:
        parent = path.rsplit("/", 1)[0]
        fixture.guest(sid, "import json,os\n" + f"path={fixture.root + '/' + parent!r}\n"
                      "os.makedirs(path,mode=0o750)\nos.chmod(path,0o750)\n"
                      "os.chmod(os.path.dirname(path),0o750)\nprint(json.dumps(True))")
        # Nested path has two directory components; total inventory stays bounded.
        for rel in ("nested", "nested/层 one"):
            manifest[rel] = {"kind": "dir", "mode": 0o750}
    fixture.put(sid, fixture.root + "/" + path, data, mode)
    manifest[path] = {"kind": "file", "mode": mode, "data": data}
    fixture.guest(sid, "import json,os\n" +
        f"paths={[fixture.root + '/' + rel if rel else fixture.root for rel in manifest]!r}\n" +
        "for path in paths:\n"
        " fd=os.open(path,os.O_RDONLY)\n"
        " try: os.fsync(fd)\n"
        " finally: os.close(fd)\nprint(json.dumps(True))")
    fixture.verify(sid, manifest)
    return manifest


def _mutate(fixture, sid, manifest, mutation, *, payload=_MUTATION_PAYLOAD):
    expected = copy.deepcopy(manifest)
    rel = next(p for p, e in expected.items() if e["kind"] == "file")
    old = expected[rel]["data"]
    path = fixture.root + "/" + rel
    suffix = payload
    prefix = "import json,os\n" + f"path={path!r}\n"
    if mutation == "append":
        source = f"with open(path,'ab',buffering=0) as f: f.write({suffix!r}); os.fsync(f.fileno())\n"
        expected[rel]["data"] = old + suffix
    elif mutation == "shrink":
        source = "with open(path,'r+b',buffering=0) as f: f.truncate(0); os.fsync(f.fileno())\n"
        expected[rel]["data"] = b""
    elif mutation == "overwrite_middle":
        source = f"with open(path,'r+b',buffering=0) as f: f.seek(3); f.write({suffix!r}); os.fsync(f.fileno())\n"
        expected[rel]["data"] = old[:3] + suffix + old[3 + len(suffix):]
    elif mutation == "sparse_extend":
        source = f"with open(path,'r+b',buffering=0) as f: f.seek({len(old) + 4097}); f.write(b'Z'); os.fsync(f.fileno())\n"
        expected[rel]["data"] = old + b"\x00" * 4097 + b"Z"
    elif mutation == "rename":
        source = f"os.rename(path,{path + '.renamed'!r})\n"
        expected[rel + ".renamed"] = expected.pop(rel)
    else:
        source = f"os.unlink(path)\nwith open(path,'xb',buffering=0) as f: f.write({suffix!r}); os.fsync(f.fileno())\nos.chmod(path,0o600)\n"
        expected[rel] = {"kind": "file", "mode": 0o600, "data": suffix}
    fixture.guest(sid, prefix + source +
                  "fd=os.open(os.path.dirname(path),os.O_RDONLY)\n"
                  "try: os.fsync(fd)\n"
                  "finally: os.close(fd)\nprint(json.dumps(True))")
    fixture.verify(sid, expected)
    return expected


def _ranges(fixture, sid, params):
    manifest = _seed(fixture, sid, params["encoding"], size=params["size"])
    data = manifest["plain.bin"]["data"]
    n = len(data)
    offset, limit = _window(n, params["window"])
    code, body, headers = fixture.raw(sid, "GET", "?path=" + g.q(fixture.root + "/plain.bin") +
                                      f"&offset={offset}&limit={limit}")
    expected = data[offset:offset + limit]
    if offset >= n and code == 416:
        try:
            refusal = json.loads(body)
        except ValueError:
            raise Mismatch("range_refusal", operation="range", expected={"http": 416, "machine_code": True},
                           observed={"http": code, "body": _content_summary(body)}) from None
        if not isinstance(refusal, dict) or not isinstance(refusal.get("code"), str):
            raise Mismatch("range_refusal", operation="range", expected={"http": 416, "machine_code": True},
                           observed={"http": code, "body": _content_summary(body)})
    elif code != 206 or body != expected or headers.get("x-total-bytes") != str(n) or headers.get("x-pt-eof") != str(offset + len(expected) >= n).lower():
        raise Mismatch("range_bytes_or_eof", operation="range",
                       expected={"http": 206, "offset": offset, "limit": limit, "body": _content_summary(expected),
                                 "x-total-bytes": str(n), "x-pt-eof": str(offset + len(expected) >= n).lower()},
                       observed={"http": code, "body": _content_summary(body), "headers": _header_summary(headers)})
    if code == 206 and (headers.get("content-length") not in (None, str(len(expected)))
                       or headers.get("x-pt-mode") != f"{manifest['plain.bin']['mode']:o}"):
        raise Mismatch("range_headers", operation="range",
                       expected={"content-length_if_present": str(len(expected)),
                                 "x-pt-mode": f"{manifest['plain.bin']['mode']:o}"},
                       observed={"http": code, "headers": _header_summary(headers)})
    fixture.metrics["verified_checkpoints"] += 1
    fixture.metrics["verified_bytes"] += len(expected)


def _metadata_case(fixture, sid, params):
    manifest = _seed(fixture, sid, params["encoding"], mode=0o600)
    mode = params["mode"]
    path = fixture.root + "/plain.bin"
    if params["sequence"] == "delete_recreate":
        manifest = _mutate(fixture, sid, manifest, "delete_recreate")
    elif params["sequence"] == "rename_chmod":
        manifest = _mutate(fixture, sid, manifest, "rename")
        path += ".renamed"
    fixture.guest(sid, "import json,os\n" + f"os.chmod({path!r},{mode})\nprint(json.dumps(True))")
    rel = next(p for p, e in manifest.items() if e["kind"] == "file")
    manifest[rel]["mode"] = mode
    fixture.verify(sid, manifest)


def _execution(fixture, sid, params):
    stdout, stderr, env = _io_values(params)
    source = ("import os,sys\n" + f"out={stdout!r}; err={stderr!r}\n" +
              "os.write(1,out.encode()); os.write(2,err.encode())\n" +
              "os.write(1,os.environ['GIGA_DYNAMIC_VALUE'].encode())\n" + f"sys.exit({params['exit_code']})")
    # Shell assignment exercises literal env quoting without depending on an undocumented exec env field.
    command = "GIGA_DYNAMIC_VALUE=" + shlex.quote(env) + " python3 -c " + shlex.quote(source)
    code, body, _ = fixture.bound.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": command, "timeout_ms": 10000})
    value = (body.get("result") or body) if isinstance(body, dict) else {}
    exit_code = value.get("exit_code", value.get("exitCode"))
    if code != 200 or type(exit_code) is not int or exit_code != params["exit_code"]:
        raise Mismatch("exec_exit", operation="exec", expected={"http": 200, "exit_code": params["exit_code"]},
                       observed={"http": code, "code": _error_code(body) if code >= 400 else None,
                                 "exit_code": _exit_summary(exit_code)})
    # invm-agent's resp uses omitempty for stdout/stderr, not for exit_code.
    # Default only absent fields: null, wrong types and any lost nonempty bytes fail.
    actual_stdout, actual_stderr = value.get("stdout", ""), value.get("stderr", "")
    if actual_stdout != stdout + env or actual_stderr != stderr:
        raise Mismatch("exec_streams_or_env", operation="exec",
                       expected={"stdout": _content_summary(stdout + env), "stderr": _content_summary(stderr)},
                       observed={"stdout": _content_summary(actual_stdout), "stderr": _content_summary(actual_stderr)})
    if value.get("truncated") or value.get("stdout_truncated") or value.get("stderr_truncated") or value.get("timed_out"):
        raise Mismatch("exec_incomplete", operation="exec", expected={"complete": True},
                       observed={key: bool(value.get(key)) for key in
                                 ("truncated", "stdout_truncated", "stderr_truncated", "timed_out")})
    fixture.metrics["verified_bytes"] = len((stdout + env + stderr).encode())
    fixture.metrics["verified_checkpoints"] = 1


def _snapshots(fixture, sid, params):
    original = _seed(fixture, sid, params["encoding"])
    journey = params["journey"]
    if journey == "stop_start":
        changed = _mutate(fixture, sid, original, params["mutation"])
        fixture.cycle(sid)
        fixture.verify(sid, changed)
        return
    snap = fixture.snapshot(sid) if journey != "fork" else None
    if journey in ("restore", "restore_cycle"):
        _mutate(fixture, sid, original, params["mutation"])
        fixture.restore(sid, snap)
        fixture.verify(sid, original)
        if journey == "restore_cycle":
            fixture.cycle(sid)
            fixture.verify(sid, original)
        return
    # A named clone must prove historical bytes, not merely copy the live head.
    # Use distinct same-size bytes so even a later overwrite_middle changes the
    # parent again, exercising both post-clone isolation directions.
    parent_before_branch = _mutate(fixture, sid, original, "overwrite_middle",
                                  payload=_CLONE_DIVERGENCE_PAYLOAD) if snap else original
    child = fixture.branch(sid, "fork" if journey == "fork" else "clone", snap)
    fixture.verify(child, original)
    changed_parent = _mutate(fixture, sid, parent_before_branch, params["mutation"])
    fixture.verify(child, original)  # Parent writes must not leak into the branch.
    changed_child = _mutate(fixture, child, original, "append" if params["mutation"] != "append" else "shrink")
    fixture.verify(sid, changed_parent)  # Child writes must not leak into the parent.
    if journey == "clone_cycle":
        fixture.cycle(child)
        fixture.verify(child, changed_child)
        fixture.verify(sid, changed_parent)


def _validated(descriptor):
    if not isinstance(descriptor, dict):
        raise ValueError("case descriptor must be an object")
    actual = next((r for r in catalog() if r["case_id"] == descriptor.get("case_id")), None)
    if actual is None or descriptor != actual:
        raise ValueError("unknown or altered dynamic case descriptor")
    return actual


def run_case(ctx, descriptor, fixture=None, *, deadline=None, cancel=None, request_timeout=300, cleanup_s=120, rep=0):
    """Execute one definition; shared fixtures retain only owned reusable family guests."""
    descriptor = _validated(descriptor)
    if min(request_timeout, cleanup_s) <= 0:
        raise ValueError("request_timeout and cleanup_s must be positive")
    owned = fixture is None
    fixture = fixture or OwnedFixture(ctx, request_timeout=request_timeout, cleanup_s=cleanup_s)
    if fixture.ctx is not ctx or fixture.active_case:
        raise ValueError("fixture context mismatch or concurrent use")
    fixture.request_timeout, fixture.cleanup_s = request_timeout, cleanup_s
    fixture.active_case = True
    fixture.events, fixture.metrics, fixture.executed = [], {}, False
    fixture.identity_failure = None
    fixture.guard = Guard(deadline if deadline is not None else time.monotonic() + 600,
                          cancel, request_timeout)
    started = time.time()
    status, category, detail = "pass", None, "client oracle verified"
    failure_evidence = None
    before_boxes, before_snaps = set(fixture.owned), set(fixture.snapshots)
    sid = None
    try:
        fixture.guard.check()
        fixture.preflight()
        sid = fixture.slot(fixture_family(descriptor["family"]))
        fixture.reset(sid)
        params, family = descriptor["params"], descriptor["family"]
        if family == "ranges":
            _ranges(fixture, sid, params)
        elif family == "mutations":
            manifest = _seed(fixture, sid, params["encoding"], params["path"])
            _mutate(fixture, sid, manifest, params["mutation"])
        elif family == "metadata":
            _metadata_case(fixture, sid, params)
        elif family == "execution":
            _execution(fixture, sid, params)
        elif family in WORKFLOWS:
            WORKFLOWS[family].run(fixture, sid, params)
        else:
            _snapshots(fixture, sid, params)
        fixture.guard.check()
    except Skip:
        status, category, detail = "skip", "prerequisite", "required target, permission or sandbox budget unavailable"
    except Incomplete as e:
        status, category, detail = "error", e.category, "case incomplete; no correctness credit"
        failure_evidence = e.evidence
    except FileRequestFailure as e:
        status, category, detail = "error", e.request_error_kind, "file transport incomplete; no correctness credit"
    except Fail as e:
        failure_evidence = getattr(e, "evidence", None)
        if failure_evidence is None or failure_evidence["expected"] is None:
            last = fixture.events[-1] if fixture.events else {}
            failure_evidence = {"operation": last.get("operation", getattr(e, "category", "contract")),
                                "expected": {"contract": getattr(e, "category", "contract")},
                                "observed": {key: last[key] for key in
                                             ("method", "status", "api_code", "response_sha256") if key in last}}
        status, category = "fail", getattr(e, "category", "contract")
        detail = json.dumps(failure_evidence, sort_keys=True, separators=(",", ":"))
    except Exception:
        status, category, detail = "error", "execution", "case execution failed; no correctness credit"
    finally:
        oracle_outcome = status
        # Capture before cleanup requests obscure the actual case observation.
        request_evidence = [event for event in fixture.events if event["kind"] in ("json", "files")][-8:]
        if fixture.pending:
            fixture.quarantined = True
        slots = set(fixture.slots.values())
        transient = [b for b in fixture.owned if b not in before_boxes and b not in slots]
        cleanup = fixture.cleanup(boxes=transient, snapshots=[s for s in fixture.snapshots if s not in before_snaps],
                                  roots=[sid] if sid else [])
        if owned:
            final_cleanup = fixture.close()
            if final_cleanup["status"] != "pass":
                cleanup = final_cleanup
        fixture.active_case = False
    if cleanup["status"] != "pass":
        if status != "fail":
            status, category = "error", "cleanup"
        detail += "; cleanup unproven; no passing credit"
    if fixture.identity_failure:
        status, category, detail = "fail", fixture.identity_failure, "response identity contradicts independently owned resource inventory"
        oracle_outcome = "fail"
    finished = time.time()
    metrics = dict(fixture.metrics)
    return {"case_id": descriptor["case_id"], "feature_id": descriptor["feature_id"],
            "oracle_id": descriptor["oracle_id"], "definition_sha256": descriptor["definition_sha256"],
            "rep": rep, "status": status, "t": [started, finished], "metrics": metrics,
            "detail": detail, "failure_category": category, "executed": fixture.executed,
            "failure_evidence": failure_evidence,
            "request_evidence": request_evidence,
            "oracle_outcome": oracle_outcome,
            "oracle_verified": status == "pass", "cleanup": cleanup,
            "evidence_sha256": _hash({"observations": fixture.events, "status": status,
                                      "oracle_outcome": oracle_outcome, "failure_evidence": failure_evidence,
                                      "definition_sha256": descriptor["definition_sha256"]})}


def run_cases(ctx, case_ids, *, fixture=None, deadline_s=1800, per_case_s=600, cleanup_s=120,
              cancel=None, request_timeout=300, rep=0, on_result=None, mutation_admission=None):
    """Run exactly the requested unique cases serially. Unstarted cases remain missing.

    All fixtures, including a supplied OwnedFixture, are closed before returning.
    No implicit case selection/substitution or retry can erase a failed attempt.
    Invocation request_timeout/cleanup_s apply even to supplied fixtures. The
    default 300-second cap does not lengthen ordinary calls beyond 30 seconds.
    A supplied mutation_admission is shared by all writes, including bounded
    cleanup; its wait consumes the active deadline and remains in request timing.
    Resource-creating requests use explicit response windows and a cleanup
    admission reserve. Pending ambiguous operations never become verified empty
    merely because a list is empty, a deadline expired or known IDs were deleted.
    """
    ids = list(case_ids)
    bank = {r["case_id"]: r for r in catalog()}
    if len(ids) != len(set(ids)) or any(cid not in bank for cid in ids):
        raise ValueError("duplicate or unknown dynamic case IDs")
    if min(deadline_s, per_case_s, cleanup_s, request_timeout) <= 0:
        raise ValueError("dynamic case deadlines must be positive")
    fixture = fixture or OwnedFixture(ctx, request_timeout=request_timeout, cleanup_s=cleanup_s,
                                      mutation_admission=mutation_admission)
    if fixture.ctx is not ctx or fixture.active_case or fixture.closed:
        raise ValueError("fixture context mismatch, closed or in use")
    fixture.request_timeout, fixture.cleanup_s = request_timeout, cleanup_s
    if mutation_admission is not None:
        fixture.mutation_admission = mutation_admission
    overall = Guard(time.monotonic() + deadline_s, cancel, request_timeout)
    results, stop_reason = [], None
    try:
        for cid in ids:
            try:
                overall.check()
            except Incomplete as e:
                stop_reason = e.category
                break
            result = run_case(ctx, bank[cid], fixture, deadline=min(overall.deadline, time.monotonic() + per_case_s),
                              cancel=cancel, request_timeout=request_timeout, cleanup_s=cleanup_s, rep=rep)
            results.append(result)
            if on_result is not None:
                on_result(result)
            if result["cleanup"]["status"] != "pass":
                stop_reason = "cleanup"
                break
            if fixture.quarantined:
                stop_reason = "fixture_quarantined"
                break
    finally:
        cleanup = fixture.close()
    if cleanup["status"] != "pass":
        for result in results:
            if result["status"] == "pass":
                result.update(status="error", failure_category="cleanup", oracle_verified=False,
                              detail="final owned-resource cleanup unproven")
                result["evidence_sha256"] = _hash({"prior": result["evidence_sha256"], "cleanup": cleanup,
                                                  "oracle_outcome": result["oracle_outcome"]})
    completed = {r["case_id"] for r in results}
    return {"case_set_id": CASE_SET_ID, "case_set_sha256": bank_sha256(), "results": results,
            "cleanup": cleanup, "coverage": {"required": len(ids), "completed": len(results),
            "passing": sum(r["status"] == "pass" for r in results),
            "missing_case_ids": [cid for cid in ids if cid not in completed], "stop_reason": stop_reason}}
