"""Bounded, client-oracled file journeys, repeatable as correctness victims under load.

Run only in Development's dedicated QA org (PT_QA_API_KEY must match the target)
or an explicitly isolated target (meta.file_workflow_isolated=true); never Production.
Each run owns a fresh namespace and at most two 1-CPU/1-GiB guests (template minima
still apply), with at most 32 inventory entries and <512 KiB logical fixture bytes
per guest (excluding repeated reads/aliases). Client-owned bytes cover a 128-KiB
binary and a 256-KiB logical sparse file with zero holes, middle/tail extents and
exact EOF; no physical-allocation assertion is made. Durable file replacement,
nested rename, unlink retention/recreation, modes and link relationships are
checked against complete path inventories and client bytes at mutation/isolation,
stop/start, fork and named snapshot clone/rollback boundaries. A separate bounded
single-file atomic API check compares every concurrent read to complete client A/B
patterns, then verifies an exact fsynced final state across stop/start. Neither
journey claims throughput, multi-file transactions or crash consistency.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import secrets
import shlex
import sys
import threading
import time
from contextlib import contextmanager
from urllib.parse import urlsplit

import gutil as g
from checks_deep_files import FileRequestFailure, _get, _put
from checks_deep_snapshot import restore
from core import Fail, Skip, check, clock

BINARY_SIZE = 128 * 1024 + 17
SPARSE_SIZE = 256 * 1024 + 37
SHAPE = (1, 1024, 10)
ATOMIC_SIZE = 128 * 1024 + 17
ATOMIC_COUNTERS = (
    "atomic_read_attempts", "atomic_read_successes", "atomic_valid_reads",
    "atomic_write_attempts", "atomic_write_successes",
    "atomic_pattern_a_reads", "atomic_pattern_b_reads",
    "atomic_overlap_reads", "atomic_overlap_writes", "atomic_overlap_ms",
    "atomic_violations", "atomic_empty_reads", "atomic_partial_reads",
    "atomic_mixed_reads", "atomic_unexpected_reads", "atomic_stale_reads",
    "atomic_read_failures", "atomic_write_failures", "atomic_http_failures",
    "atomic_timeouts", "atomic_transport_failures", "atomic_response_failures",
    "atomic_concurrency_failures", "atomic_worker_failures", "atomic_worker_cancellations",
    "atomic_workers_joined", "atomic_final_checkpoints",
)


def _preflight(ctx):
    url = urlsplit(ctx.t.api)
    host = (url.hostname or "").lower()
    dev = url.scheme == "https" and host == "api-dev.platinum.dev" and url.port in (None, 443)
    production = host == "api.platinum.dev" or host.endswith(".api.platinum.dev")
    if production or not ((dev and os.environ.get("PT_QA_API_KEY") == ctx.t.key and ctx.t.key)
                          or ctx.t.meta.get("file_workflow_isolated") is True):
        raise Skip("file workflows need Development PT_QA_API_KEY or an isolated bench/lane target "
                   "with meta.file_workflow_isolated=true; Production is forbidden")


def _guest(ctx, sid, source):
    out, _, _ = ctx.exec(sid, "python3 -c " + shlex.quote(source), timeout_ms=30000)
    try:
        return json.loads(out)
    except ValueError as e:
        raise Fail(f"file workflow guest returned invalid evidence: {out[:160]!r}") from e


def _fsync(ctx, sid, root, paths):
    _guest(ctx, sid, "import json,os\n"
           f"paths={json.dumps([root + '/' + p for p in paths])}\n"
           "for path in paths:\n"
           "    fd=os.open(path,os.O_RDONLY)\n"
           "    try: os.fsync(fd)\n"
           "    finally: os.close(fd)\n"
           "print(json.dumps({'fsynced':len(paths)}))")


def _sparse_extents(nonce):
    return [(4093, hashlib.shake_256(f"{nonce}:sparse-middle".encode()).digest(1031)),
            (SPARSE_SIZE - 113, hashlib.shake_256(f"{nonce}:sparse-tail".encode()).digest(79))]


def _manifest(nonce):
    """All expected values originate here, before any guest read."""
    def file(data, mode=0o640):
        return {"kind": "file", "mode": mode, "data": data}
    sparse = bytearray(SPARSE_SIZE)
    for offset, data in _sparse_extents(nonce):
        sparse[offset:offset + len(data)] = data

    return {
        "": {"kind": "dir", "mode": 0o750, "absent": ["atomic.tmp", "missing-target"]},
        "nested": {"kind": "dir", "mode": 0o750},
        "nested/层 one": {"kind": "dir", "mode": 0o750},
        "nested/层 one/深": {"kind": "dir", "mode": 0o750},
        "binary.bin": file(hashlib.shake_256(f"{nonce}:binary".encode()).digest(BINARY_SIZE), 0o600),
        "empty": file(b"", 0o600),
        "notes.txt": file(f"{nonce}: original\nsecond line\r\nnaïve λ 雪\n".encode()),
        "nested/层 one/深/-λ file.txt": file(f"{nonce}: nested unicode and spaces\n".encode()),
        "run.sh": file(f"#!/bin/sh\nprintf '%s\\n' '{nonce}'\n".encode(), 0o755),
        "sparse.bin": file(bytes(sparse), 0o600),
        "deleted.txt": file(f"{nonce}: must stay deleted after mutation\n".encode(), 0o600),
        "recreated.txt": file(f"{nonce}: old incarnation\n".encode(), 0o600),
    }


def _seed(ctx, sid, root_parent="/root"):
    nonce = secrets.token_hex(12)
    root = f"{root_parent}/giga-wf-files-{nonce}"
    manifest = _manifest(nonce)
    dirs = [p for p, ent in manifest.items() if ent["kind"] == "dir"]
    _guest(ctx, sid, "import json,os\n"
           f"root={root!r}\n"
           f"dirs={json.dumps(dirs)}\n"
           "for rel in dirs:\n"
           "    path=root+'/'+rel if rel else root\n"
           "    os.mkdir(path,0o750)\n"
           "    os.chmod(path,0o750)\n"
           "print(json.dumps({'created':len(dirs)}))")
    for rel, ent in manifest.items():
        if ent["kind"] == "file" and rel != "sparse.bin":
            _put(ctx, sid, root + "/" + rel, ent["data"], mode=f"{ent['mode']:04o}")
    # Write only extents and truncate to the client-known logical EOF. Holes must
    # read as zeros, independent of whether the filesystem allocates their blocks.
    extents = [(offset, base64.b64encode(data).decode()) for offset, data in _sparse_extents(nonce)]
    _guest(ctx, sid, "import base64,json,os\n"
           f"path={root + '/sparse.bin'!r}\n"
           f"extents={extents!r}\n"
           "with open(path,'xb',buffering=0) as f:\n"
           f"    f.truncate({SPARSE_SIZE})\n"
           "    for offset,data in extents:\n"
           "        f.seek(offset)\n"
           "        view=memoryview(base64.b64decode(data))\n"
           "        while view: view=view[f.write(view):]\n"
           "    os.fchmod(f.fileno(),0o600)\n"
           "    os.fsync(f.fileno())\n"
           "print(json.dumps({'sparse_created':True}))")
    # Optional means an explicit ENOTSUP/ENOSYS, not a failed setup or an omitted check.
    caps = _guest(ctx, sid, "import errno,json,os\n"
                  f"root={root!r}\n"
                  "caps={}\n"
                  "for kind in ('symlink','hardlink'):\n"
                  "    try:\n"
                  "        if kind=='symlink': os.symlink('binary.bin',root+'/relative-link')\n"
                  "        else: os.link(root+'/binary.bin',root+'/binary.hard')\n"
                  "    except OSError as e:\n"
                  "        if e.errno not in (errno.ENOTSUP,errno.EOPNOTSUPP,errno.ENOSYS): raise\n"
                  "        caps[kind]=False\n"
                  "    else: caps[kind]=True\n"
                  "if caps['symlink']:\n"
                  "    os.symlink(root+'/notes.txt',root+'/absolute-link')\n"
                  "    os.symlink('missing-target',root+'/dangling-link')\n"
                  "print(json.dumps(caps))")
    if not isinstance(caps, dict) or any(type(caps.get(k)) is not bool for k in ("symlink", "hardlink")):
        raise Fail(f"invalid link capability evidence: {caps!r}")
    for kind, enabled in caps.items():
        ctx.metric(f"{kind}_covered", int(enabled))
        if not enabled:
            ctx.note(f"{kind} coverage unavailable: guest filesystem explicitly returned ENOTSUP/ENOSYS")
    if caps["hardlink"]:
        manifest["binary.hard"] = {**manifest["binary.bin"], "hardlink_to": "binary.bin"}
    if caps["symlink"]:
        for path, target in (("relative-link", "binary.bin"), ("absolute-link", root + "/notes.txt"),
                             ("dangling-link", "missing-target")):
            manifest[path] = {"kind": "link", "target": target}
    _fsync(ctx, sid, root, [p for p, e in manifest.items() if e["kind"] != "link"])
    _fsync(ctx, sid, root_parent, [""])
    ctx.metric("fixture_bytes", sum(len(e["data"]) for e in manifest.values()
                                    if e["kind"] == "file" and "hardlink_to" not in e))
    _verify(ctx, sid, root, manifest, "seed")
    return root, manifest


def _inventory(ctx, sid, root):
    return _guest(ctx, sid, "import json,os,stat\n"
                  f"root={root!r}\n"
                  "entries={}\n"
                  "pending=['']\n"
                  "while pending:\n"
                  "    rel=pending.pop()\n"
                  "    path=root+'/'+rel if rel else root\n"
                  "    try: st=os.lstat(path)\n"
                  "    except FileNotFoundError: continue\n"
                  "    kind='link' if stat.S_ISLNK(st.st_mode) else 'dir' if stat.S_ISDIR(st.st_mode) else 'file' if stat.S_ISREG(st.st_mode) else 'other'\n"
                  "    ent={'kind':kind,'mode':stat.S_IMODE(st.st_mode),'size':st.st_size,'ino':st.st_ino,'dev':st.st_dev,'nlink':st.st_nlink}\n"
                  "    if kind=='link': ent['target']=os.readlink(path)\n"
                  "    entries[rel]=ent\n"
                  "    if len(entries)>32: raise RuntimeError('fixture has more than 32 entries')\n"
                  "    if kind=='dir':\n"
                  "        with os.scandir(path) as it:\n"
                  "            for child in it:\n"
                  "                pending.append(rel+'/'+child.name if rel else child.name)\n"
                  "                if len(pending)+len(entries)>32: raise RuntimeError('fixture has more than 32 entries')\n"
                  "print(json.dumps(entries,ensure_ascii=True))")


def _metadata_differences(manifest, actual):
    if not isinstance(actual, dict):
        return [f"inventory is not an object: {str(actual)[:80]}"]
    bad = []
    missing, extra = set(manifest) - set(actual), set(actual) - set(manifest)
    if missing:
        bad.append(f"missing paths {sorted(missing)!r}")
    if extra:
        bad.append(f"unexpected paths {sorted(extra)!r}")
    for rel in sorted(set(manifest) & set(actual)):
        want, got = manifest[rel], actual[rel]
        if not isinstance(got, dict):
            bad.append(f"{rel or '.'}: malformed metadata")
            continue
        for key in ("kind", "mode", "target"):
            if key in want and got.get(key) != want[key]:
                got_text = oct(got[key]) if key == "mode" and isinstance(got.get(key), int) else repr(got.get(key))
                want_text = oct(want[key]) if key == "mode" else repr(want[key])
                bad.append(f"{rel or '.'}: {key} {got_text} wanted {want_text}")
        if want["kind"] == "file" and got.get("size") != len(want["data"]):
            bad.append(f"{rel}: size {got.get('size')} wanted {len(want['data'])}")
        if "hardlink_to" in want:
            peer = actual.get(want["hardlink_to"])
            if (not isinstance(peer, dict) or not isinstance(got.get("ino"), int) or got.get("ino", 0) <= 0
                    or (got.get("dev"), got.get("ino")) != (peer.get("dev"), peer.get("ino"))
                    or not isinstance(got.get("nlink"), int) or got["nlink"] < 2):
                bad.append(f"{rel}: no longer shares an inode with {want['hardlink_to']}")
    return bad


def _increment(ctx, name, amount=1):
    ctx.metric(name, ctx.metrics.get(name, 0) + amount)


def _lost(ctx, sid, stage, detail, evidence):
    ctx.metric("state_loss", 1)
    _increment(ctx, "verification_failures")
    _increment(ctx, evidence)
    raise Fail(f"SEVERITY-1 state loss: {sid} {stage}: {detail}")


def _verify(ctx, sid, root, manifest, stage, absent=(), request_options=None):
    """Credit comparisons only once the entire checkpoint has passed."""
    t0 = clock()
    absent = set(manifest[""].get("absent", ())) | set(absent)
    if absent & set(manifest):
        raise Fail(f"invalid client oracle: expected both present and absent: {sorted(absent & set(manifest))}")
    try:
        actual = _inventory(ctx, sid, root)
        if not isinstance(actual, dict):
            raise Fail(f"file workflow inventory is not an object: {str(actual)[:80]}")
    except Exception:
        _increment(ctx, "verification_failures")
        _increment(ctx, "inventory_failures")
        raise
    bad = _metadata_differences(manifest, actual)
    if bad:
        if set(manifest) - set(actual):
            _increment(ctx, "missing_path_failures")
        _lost(ctx, sid, stage, f"{root}: " + "; ".join(bad[:5]), "metadata_mismatches")
    # Exact inventory equality also rejects every unexpected path, not merely
    # these named tombstones. Named negatives make absence comparison work explicit.
    reads = {p: e["data"] for p, e in manifest.items() if e["kind"] == "file"}
    for rel, ent in manifest.items():
        if ent["kind"] == "link" and ent["target"] != "missing-target":
            target = ent["target"].removeprefix(root + "/")
            reads[rel] = manifest[target]["data"]
    for rel, expected in reads.items():
        try:
            code, data, _, _ = _get(ctx, sid, root + "/" + rel, expect=None, **(request_options or {}))
            if code != 200:
                # The API also uses 404 for guest/proxy read errors. Only the
                # independent inventory or a successful wrong body proves loss.
                raise FileRequestFailure(f"{sid} {stage}: GET {root}/{rel} -> HTTP {code}: {data[:120]!r}",
                                         status=code, kind="http" if code else "transport")
        except Exception:
            _increment(ctx, "verification_failures")
            _increment(ctx, "read_failures")
            raise
        if data != expected:
            offset = next((i for i, (a, b) in enumerate(zip(data, expected)) if a != b), min(len(data), len(expected)))
            _lost(ctx, sid, stage, f"{root}/{rel}: wrong bytes at offset {offset}; size {len(data)} wanted {len(expected)}; "
                  f"sha256 {hashlib.sha256(data).hexdigest()} wanted {hashlib.sha256(expected).hexdigest()}",
                  "byte_mismatches")
    ctx.time(f"verify_{stage}", (clock() - t0) * 1000)
    _increment(ctx, "verified_checkpoints")
    _increment(ctx, "verified_logical_bytes", sum(len(data) for data in reads.values()))
    _increment(ctx, "verified_file_reads", len(reads))
    _increment(ctx, "verified_path_comparisons", len(manifest) + len(absent))
    _increment(ctx, "verified_absence_comparisons", len(absent))


def _mutate(ctx, sid, root, before, role, unchanged=()):
    """Expected deltas are computed from client bytes; every operation gets a checkpoint."""
    manifest = copy.deepcopy(before)

    def checkpoint(operation):
        _verify(ctx, sid, root, manifest, f"{role}_{operation}")
        for peer, expected in unchanged:
            _verify(ctx, peer, root, expected, f"unchanged_after_{role}_{operation}",
                    absent=set(manifest) - set(expected))

    data = f"{root}: {role} overwritten\n".encode()
    _put(ctx, sid, root + "/notes.txt", data, mode="0640")
    manifest["notes.txt"]["data"] = data
    _fsync(ctx, sid, root, ["notes.txt"])
    checkpoint("overwrite")

    suffix = hashlib.shake_256(f"{root}:{role}:append".encode()).digest(4097)
    _guest(ctx, sid, "import base64,json,os\n"
           f"path={root + '/binary.bin'!r}\n"
           f"data=base64.b64decode({base64.b64encode(suffix).decode()!r})\n"
           "with open(path,'ab',buffering=0) as f:\n"
           "    view=memoryview(data)\n"
           "    while view: view=view[f.write(view):]\n"
           "    os.fsync(f.fileno())\n"
           "print(json.dumps({'appended':len(data)}))")
    manifest["binary.bin"]["data"] += suffix
    if "binary.hard" in manifest:
        manifest["binary.hard"]["data"] = manifest["binary.bin"]["data"]
    checkpoint("append_fsync")

    # Keep half the new suffix: both append retention and removal of the old tail matter.
    size = len(manifest["binary.bin"]["data"]) - len(suffix) // 2
    _guest(ctx, sid, "import json,os\n"
           f"with open({root + '/binary.bin'!r},'r+b',buffering=0) as f:\n"
           f"    f.truncate({size})\n"
           "    os.fsync(f.fileno())\n"
           f"print(json.dumps({{'truncated':{size}}}))")
    manifest["binary.bin"]["data"] = manifest["binary.bin"]["data"][:size]
    if "binary.hard" in manifest:
        manifest["binary.hard"]["data"] = manifest["binary.bin"]["data"]
    checkpoint("truncate_fsync")

    # Fill a former hole without touching the existing extents or logical EOF.
    offset = 96 * 1024 + 7
    patch = b"\xa5" + hashlib.shake_256(f"{root}:{role}:sparse".encode()).digest(2052)
    _guest(ctx, sid, "import base64,json,os\n"
           f"with open({root + '/sparse.bin'!r},'r+b',buffering=0) as f:\n"
           f"    f.seek({offset})\n"
           f"    view=memoryview(base64.b64decode({base64.b64encode(patch).decode()!r}))\n"
           "    while view: view=view[f.write(view):]\n"
           "    os.fsync(f.fileno())\n"
           "print(json.dumps({'sparse_patched':True}))")
    old = manifest["sparse.bin"]["data"]
    manifest["sparse.bin"]["data"] = old[:offset] + patch + old[offset + len(patch):]
    checkpoint("sparse_extent_fsync")

    # Replace an unlinked staging inode, not one of the binary hardlink names.
    # fsync staging contents before replace, then the containing directory.
    replacement = f"{root}: {role} atomic replacement\n".encode()
    _put(ctx, sid, root + "/atomic.tmp", replacement, mode="0640")
    _fsync(ctx, sid, root, ["atomic.tmp"])
    _guest(ctx, sid, "import json,os\n"
           f"os.replace({root + '/atomic.tmp'!r},{root + '/notes.txt'!r})\n"
           "print(json.dumps({'replaced':True}))")
    manifest["notes.txt"] = {"kind": "file", "mode": 0o640, "data": replacement}
    _fsync(ctx, sid, root, [""])
    checkpoint("atomic_replace_fsync")

    destination = f"{role}-renamed"
    _guest(ctx, sid, "import json,os\n"
           f"os.rename({root + '/nested'!r},{root + '/' + destination!r})\n"
           "print(json.dumps({'renamed':True}))")
    for path in list(manifest):
        if path == "nested" or path.startswith("nested/"):
            manifest[destination + path[len("nested"):]] = manifest.pop(path)
            manifest[""]["absent"].append(path)
    _fsync(ctx, sid, root, [""])
    checkpoint("nested_rename_fsync")

    _guest(ctx, sid, "import json,os\n"
           f"os.unlink({root + '/deleted.txt'!r})\n"
           f"os.unlink({root + '/recreated.txt'!r})\n"
           "print(json.dumps({'unlinked':2}))")
    for path in ("deleted.txt", "recreated.txt"):
        del manifest[path]
        manifest[""]["absent"].append(path)
    _fsync(ctx, sid, root, [""])
    checkpoint("unlink_fsync")

    reincarnated = f"{root}: {role} new incarnation\n".encode()
    _put(ctx, sid, root + "/recreated.txt", reincarnated, mode="0600")
    manifest["recreated.txt"] = {"kind": "file", "mode": 0o600, "data": reincarnated}
    manifest[""]["absent"].remove("recreated.txt")
    _fsync(ctx, sid, root, ["recreated.txt", ""])
    checkpoint("recreate_fsync")

    marker = f"{role}-only.txt"
    data = f"{root}: private to {role}\n".encode()
    _put(ctx, sid, root + "/" + marker, data, mode="0600")
    manifest[marker] = {"kind": "file", "mode": 0o600, "data": data}
    _guest(ctx, sid, "import json,os\n"
           f"os.chmod({root + '/notes.txt'!r},0o600)\n"
           + (f"os.unlink({root + '/relative-link'!r})\nos.symlink({marker!r},{root + '/relative-link'!r})\n"
              if "relative-link" in manifest else "")
           + "print(json.dumps({'metadata_changed':True}))")
    manifest["notes.txt"]["mode"] = 0o600
    if "relative-link" in manifest:
        manifest["relative-link"]["target"] = marker
    _fsync(ctx, sid, root, [marker, "notes.txt", ""])
    checkpoint("private_paths_metadata")
    return manifest


def _cycle(ctx, sid, label):
    t0 = clock()
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"{label}: stop -> HTTP {code}: {str(body)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=180, step=0.5)
    ctx.time(f"{label}_stop", (clock() - t0) * 1000)
    t0 = clock()
    g.start(ctx, sid, timeout=180)
    ctx.exec(sid, "true")
    ctx.time(f"{label}_start_to_exec", (clock() - t0) * 1000)


def _snapshot(ctx, sid, snapshots):
    t0 = clock()
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
    snap = body.get("id") if isinstance(body, dict) else None
    if isinstance(snap, str) and snap.startswith("snap_"):
        snapshots.append((sid, snap))
    if code not in (200, 202) or not isinstance(snap, str) or not snap.startswith("snap_"):
        raise Fail(f"snapshot -> HTTP {code}: {str(body)[:160]}")
    g.until(lambda: _snapshot_list(ctx, sid, snap, present=True), 240, 1, f"snapshot {snap} listed")
    ctx.time("snapshot_to_listed", (clock() - t0) * 1000)
    return snap


def _snapshot_list(ctx, sid, snap, present):
    code, rows, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")
    if code != 200 or not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("id"), str) for r in rows):
        raise Fail(f"snapshot list -> HTTP {code}: {str(rows)[:160]}")
    return (snap in [r["id"] for r in rows]) == present


def _branch(ctx, sid, operation, snapshots, snap=None):
    t0 = clock()
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/{operation}",
                            {"snapshot_id": snap} if snap else {}, timeout=240, retry_503=False)
    cid = body.get("id") if isinstance(body, dict) else None
    # Adopt even an invalid-status response's resource, before validating its contract.
    if isinstance(cid, str) and cid.startswith("sbx_") and cid != sid and cid not in ctx.sandboxes:
        ctx.adopt(cid)
    returned_snap = body.get("snapshot_id") if isinstance(body, dict) else None
    if operation == "fork" and isinstance(returned_snap, str) and returned_snap.startswith("snap_"):
        snapshots.append((sid, returned_snap))
    if code not in (200, 201, 202) or not isinstance(cid, str) or not cid.startswith("sbx_") or cid == sid:
        raise Fail(f"{operation} -> HTTP {code}: {str(body)[:160]}")
    if snap and returned_snap != snap:
        raise Fail(f"clone answered snapshot {returned_snap!r}, wanted {snap}")
    ctx.wait_state(cid, {"running"}, timeout=240)
    ctx.exec(cid, "true")
    ctx.time(f"{operation}_to_exec", (clock() - t0) * 1000)
    return cid


@contextmanager
def _resources(ctx, boxes):
    _preflight(ctx)
    # Reserve ALL children before creating or proving anything: a later budget Skip
    # must not turn half a preservation journey into an apparently inapplicable row.
    if boxes > 1:
        ctx.reserve(boxes - 1)
    start = len(ctx.sandboxes)
    snapshots = []
    ctx.metric("state_loss", 0)
    ctx.metric("cleanup_api_verified", 0)
    for name in ("verified_checkpoints", "verified_logical_bytes", "verified_file_reads",
                 "verified_path_comparisons", "verified_absence_comparisons",
                 "verification_failures", "metadata_mismatches", "byte_mismatches",
                 "missing_path_failures", "read_failures", "inventory_failures"):
        ctx.metric(name, 0)
    try:
        yield snapshots
    except Skip as e:
        raise Fail(f"file workflow incomplete after setup: {e}") from e
    finally:
        primary = sys.exc_info()[1]
        errors = []
        with ctx.cleanup_phase():
            for sid, snap in reversed(snapshots):
                try:
                    code, body, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")
                    if code not in (200, 202, 204, 404):
                        raise Fail(f"HTTP {code}: {str(body)[:100]}")
                    g.until(lambda: _snapshot_list(ctx, sid, snap, present=False), 60, 0.5, f"snapshot {snap} removed")
                except Exception as e:  # noqa: BLE001 — attempt every owned resource
                    errors.append(f"snapshot {snap}: {e}")
            for sid in reversed(ctx.sandboxes[start:]):
                try:
                    code = ctx.delete(sid)
                    if code not in (200, 202, 204, 404):
                        raise Fail(f"DELETE HTTP {code}")
                    g.until(lambda: ctx.req("GET", f"/v1/sandboxes/{sid}")[0] == 404, 60, 0.5, f"sandbox {sid} API-deleted")
                    ctx.sandboxes.remove(sid)
                except Exception as e:  # noqa: BLE001
                    errors.append(f"sandbox {sid}: {e}")
        ctx.metric("cleanup_api_verified", int(not errors))
        if errors:
            raise Fail((f"{primary}; " if primary else "") + "cleanup failed: " + "; ".join(errors)) from primary


def _box(ctx, template=None):
    sid, _ = ctx.create(template=template or ctx.t.meta.get("proc_template") or None, shape=SHAPE)
    ctx.wait_state(sid, {"running"}, timeout=180)
    if not g.has(ctx, sid, "python3"):
        raise Fail("file preservation fixture needs a Python 3 guest template; no journey was proved")
    return sid


def _atomic_patterns(nonce):
    a = hashlib.shake_256(f"{nonce}:atomic-A".encode()).digest(ATOMIC_SIZE)
    return a, bytes(value ^ 0xff for value in a)


def _atomic_read_kind(data, patterns):
    """Never derive an expected body or checksum from the guest."""
    for index, expected in enumerate(patterns):
        if data == expected:
            return "valid", index
    if not data:
        return "empty", None
    if len(data) != len(patterns[0]):
        return "partial", None
    if all(value in (a, b) for value, a, b in zip(data, *patterns)):
        return "mixed", None
    return "unexpected", None


def _atomic_put(ctx, sid, path, data, timeout=8, *, _observe=None, _guard=None, _on_dispatch=None):
    body, _ = _put(ctx, sid, path, data, mode="0640", atomic=True, timeout=timeout,
                   attempts=1, raise_transport=True, _observe=_observe, _guard=_guard, _on_dispatch=_on_dispatch)
    if (not isinstance(body, dict) or body.get("ok") is not True or body.get("atomic") is not True
            or type(body.get("size")) is not int or body["size"] != len(data) or body.get("mode") != "640"):
        raise FileRequestFailure(f"atomic PUT acknowledgement is not exact: {str(body)[:160]}",
                                 status=200, kind="response", error_type="AtomicAcknowledgement")


def _atomic_workers(ctx, sid, path, patterns, *, write_limit=24, reads_per_reader=96,
                    duration=30, request_timeout=8):
    """One writer and two readers; only bounded request traces cross back to the owner.

    Socket timeouts bound idle I/O waits; the shared deadline stops scheduling.
    Every started worker is joined before returning or propagating an exception.
    Bodies are compared immediately and discarded, not retained as an oracle.
    Reader offers follow actual admitted write dispatches, four per reader/write
    with the default limits. Writers never wait for reader progress or acknowledgements.
    """
    from dynamic_cases import Guard, Incomplete
    if not (1 <= write_limit <= 24 and 1 <= reads_per_reader <= 96
            and 0 < duration <= 30 and 0 < request_timeout <= 8):
        raise ValueError("atomic worker limits exceed the bounded fixture")
    gate, stop = threading.Event(), threading.Event()
    deadline = time.monotonic() + duration
    case_guard = getattr(ctx, "_case_guard", None)

    def cancelled():
        if case_guard is not None:
            case_guard.check()
        return stop.is_set()

    guard = Guard(min(deadline, case_guard.deadline) if case_guard is not None else deadline,
                  cancelled, request_timeout)
    writes, reads, errors = [], [[], []], []
    dispatch = threading.Condition()
    dispatched_writes, writer_done = 0, False

    def write_dispatched():
        nonlocal dispatched_writes
        with dispatch:
            dispatched_writes += 1
            dispatch.notify_all()

    def request(trace, operation, pattern=None):
        wall_started = time.monotonic()
        row = {"pattern": pattern, "kind": "worker_failure"}
        try:
            if operation == "write":
                _atomic_put(ctx, sid, path, patterns[pattern], request_timeout,
                            _observe=row.update, _guard=guard, _on_dispatch=write_dispatched)
                row.update(kind="valid", status=200)
            else:
                code, data, _, _ = _get(ctx, sid, path, expect=None, timeout=request_timeout,
                                        attempts=1, raise_transport=True, _observe=row.update, _guard=guard)
                row["status"] = code
                if code != 200:
                    raise FileRequestFailure(f"atomic reader -> HTTP {code}: {data[:120]!r}",
                                             status=code, kind="http" if code else "transport",
                                             error_type="HTTPError" if code else "")
                kind, observed = _atomic_read_kind(data, patterns)
                row.update(kind=kind, pattern=observed, size=len(data))
                if kind != "valid":
                    row["detail"] = f"{kind} body: {len(data)} B, sha256 {hashlib.sha256(data).hexdigest()}"
                    stop.set()
        except FileRequestFailure as e:
            row.update(kind="request_failure", status=e.http_status,
                       error_kind=e.request_error_kind, error_type=e.request_error_type, detail=str(e))
            stop.set()
        finally:
            row["wall_ms"] = (time.monotonic() - wall_started) * 1000
            # Only actual HTTP I/O supplies start/end. Queued or cancelled work
            # is neither an attempt nor evidence of reader/writer overlap.
            if "start" in row:
                trace.append(row)

    def worker(trace, operation, limit):
        nonlocal writer_done
        try:
            gate.wait()
            for index in range(limit):
                if stop.is_set() or time.monotonic() >= deadline:
                    break
                if operation == "read":
                    # Spread the unchanged read budget over admitted writes,
                    # rather than exhausting it while the writer is queued.
                    required = index * write_limit // limit + 1
                    with dispatch:
                        while dispatched_writes < required and not writer_done and not stop.is_set():
                            dispatch.wait(timeout=min(0.1, guard.timeout()))
                        if dispatched_writes < required or stop.is_set():
                            break
                # Seed is A, so the first replacement must be B.
                request(trace, operation, (index + 1) % 2 if operation == "write" else None)
        except Exception as e:  # noqa: BLE001 — surface worker faults, never lose them in a thread
            run_stop = getattr(ctx, "stop", None)
            if (isinstance(e, Incomplete) and e.category == "cancelled"
                    and run_stop is not None and run_stop.is_set()):
                # Only the coordinator's stop is incomplete. Local worker faults
                # and exhausted request/admission budgets remain failures.
                errors.append(e)
            else:
                errors.append(f"{operation} worker: {type(e).__name__}: {e}")
            stop.set()
        finally:
            if operation == "write":
                with dispatch:
                    writer_done = True
                    dispatch.notify_all()

    nonce = secrets.token_hex(4)
    workers = [threading.Thread(target=worker, args=(writes, "write", write_limit),
                                name=f"giga-atomic-{nonce}-writer")]
    workers += [threading.Thread(target=worker, args=(trace, "read", reads_per_reader),
                                 name=f"giga-atomic-{nonce}-reader-{index}")
                for index, trace in enumerate(reads)]
    started = []
    try:
        for thread in workers:
            thread.start()
            started.append(thread)
        gate.set()
        for thread in started:
            thread.join(timeout=max(0, deadline - time.monotonic()))
    finally:
        stop.set()
        gate.set()
        with dispatch:
            dispatch.notify_all()
        for thread in started:
            thread.join()
        ctx.metric("atomic_workers_joined", len(started))
    return writes, sorted(reads[0] + reads[1], key=lambda row: row["start"]), errors


def _atomic_evaluate(ctx, sid, writes, reads, worker_errors=()):
    """Check complete bodies, causal freshness and actual successful-request overlap.

    An old inode opened during replacement is legal. A body is stale only when
    its pattern is impossible throughout that read's request interval.
    """
    from dynamic_cases import Incomplete
    cancellations = [e for e in worker_errors if isinstance(e, Incomplete) and e.category == "cancelled"]
    details = [e for e in worker_errors if not (isinstance(e, Incomplete) and e.category == "cancelled")]
    ctx.metric("atomic_write_attempts", len(writes))
    ctx.metric("atomic_read_attempts", len(reads))
    ctx.metric("atomic_worker_failures", len(details))
    ctx.metric("atomic_worker_cancellations", len(cancellations))
    successful_writes = [row for row in writes if row["kind"] == "valid"]
    ctx.metric("atomic_write_successes", len(successful_writes))
    ctx.metric("atomic_read_successes", sum(row.get("status") == 200 for row in reads))
    for operation, rows in (("write", writes), ("read", reads)):
        for row in rows:
            elapsed = row.get("wall_ms", (row["end"] - row["start"]) * 1000)
            ctx.time("atomic_" + operation, elapsed)
            if row["kind"] == "request_failure":
                _increment(ctx, f"atomic_{operation}_failures")
                name = {"http": "http_failures", "timeout": "timeouts",
                        "transport": "transport_failures", "response": "response_failures"}[row["error_kind"]]
                _increment(ctx, "atomic_" + name)
                ctx.time(f"atomic_{operation}_{row['error_kind']}", elapsed)
                details.append(f"{operation} {row['error_kind']} {row['error_type']}: {row['detail']}")
    valid, violations = [], []
    for row in reads:
        kind = row["kind"]
        if kind in ("request_failure", "worker_failure"):
            continue
        if kind == "valid":
            prior = [w for w in successful_writes if w["end"] <= row["start"]]
            latest = max(prior, key=lambda w: w["end"])["pattern"] if prior else 0
            # An unacknowledged write may still have published its complete body.
            # Its timeout/refusal is already a failure, not evidence of corruption.
            possible = ({latest}
                        | {w["pattern"] for w in successful_writes
                           if w["start"] < row["end"] and w["end"] > row["start"]}
                        | {w["pattern"] for w in writes
                           if w["kind"] != "valid" and w["start"] < row["end"]})
            if row["pattern"] not in possible:
                kind = "stale"
            else:
                valid.append(row)
                _increment(ctx, "atomic_pattern_a_reads" if row["pattern"] == 0 else "atomic_pattern_b_reads")
        if kind != "valid":
            _increment(ctx, "atomic_" + kind + "_reads")
            violations.append(row["detail"] if "detail" in row else f"stale complete pattern {'AB'[row['pattern']]}")
    ctx.metric("atomic_valid_reads", len(valid))
    ctx.metric("atomic_violations", len(violations))
    overlapping_reads, overlapping_writes, intervals = set(), set(), []
    for ri, read in enumerate(valid):
        for wi, write in enumerate(successful_writes):
            begin, end = max(read["start"], write["start"]), min(read["end"], write["end"])
            if begin < end:
                overlapping_reads.add(ri)
                overlapping_writes.add(wi)
                intervals.append((begin, end))
    # Union the intervals: two readers observing the same write do not double its duration.
    overlap, through = 0.0, float("-inf")
    for begin, end in sorted(intervals):
        overlap += max(0, end - max(begin, through))
        through = max(through, end)
    ctx.metric("atomic_overlap_reads", len(overlapping_reads))
    ctx.metric("atomic_overlap_writes", len(overlapping_writes))
    ctx.metric("atomic_overlap_ms", overlap * 1000)
    run_stop = getattr(ctx, "stop", None)
    cancelled = bool(cancellations) or (run_stop is not None and run_stop.is_set())
    enough = (len(valid) >= 8 and len(overlapping_reads) >= 8 and len(overlapping_writes) >= 4
              and ctx.metrics["atomic_pattern_a_reads"] >= 2 and ctx.metrics["atomic_pattern_b_reads"] >= 2)
    if not enough and not cancelled:
        ctx.metric("atomic_concurrency_failures", 1)
        details.append(f"insufficient real overlap: {len(valid)} valid reads, "
                       f"{len(overlapping_reads)} overlapping reads/{len(overlapping_writes)} writes, "
                       f"A/B={ctx.metrics['atomic_pattern_a_reads']}/{ctx.metrics['atomic_pattern_b_reads']}; "
                       "need >=8 valid and overlapping reads, >=4 overlapping writes and >=2 reads of each pattern")
    if violations:
        _lost(ctx, sid, "atomic_visibility", "; ".join((violations + details)[:6]), "byte_mismatches")
    if details:
        _increment(ctx, "verification_failures")
        _increment(ctx, "read_failures", ctx.metrics["atomic_read_failures"])
        raise Fail("atomic visibility not proved: " + "; ".join(details[:6]))
    if cancelled:
        # Every observed byte/request/worker failure above wins over cancellation.
        # An interrupted oracle cannot reach its durability checkpoints or pass.
        raise cancellations[0] if cancellations else Incomplete("cancelled")


def _atomic_finish(ctx, sid, root, manifest, final):
    """A distinct exact final body prevents a stale legal A/B read from passing retention."""
    _atomic_put(ctx, sid, root + "/atomic.bin", final)
    manifest["atomic.bin"]["data"] = final
    _fsync(ctx, sid, root, ["atomic.bin", ""])
    _verify(ctx, sid, root, manifest, "atomic_final_before_restart",
            request_options={"attempts": 1, "raise_transport": True, "timeout": 8})
    _increment(ctx, "atomic_final_checkpoints")
    _cycle(ctx, sid, "atomic_final")
    _verify(ctx, sid, root, manifest, "atomic_final_after_restart",
            request_options={"attempts": 1, "raise_transport": True, "timeout": 8})
    _increment(ctx, "atomic_final_checkpoints")


@check("wf.files.atomic_visibility", "files")
def atomic_visibility(ctx):
    """Single-file atomic API replacement exposes only complete client A/B bodies to
    concurrent API readers; sufficient measured request overlap is mandatory.
    An exact final write/fsync and independent byte/metadata checks straddle stop/start.
    This is neither a multi-file transaction nor a crash-consistency claim."""
    with _resources(ctx, 1):
        for name in ATOMIC_COUNTERS:
            ctx.metric(name, 0)
        sid = _box(ctx, template=ctx.t.meta.get("atomic_template"))
        nonce = secrets.token_hex(12)
        root = f"/root/giga-wf-files-atomic-{nonce}"
        patterns = _atomic_patterns(nonce)
        manifest = {"": {"kind": "dir", "mode": 0o750},
                    "atomic.bin": {"kind": "file", "mode": 0o640, "data": patterns[0]}}
        _guest(ctx, sid, f"import json,os\nos.mkdir({root!r},0o750)\nos.chmod({root!r},0o750)\n"
               "print(json.dumps({'created':True}))")
        _atomic_put(ctx, sid, root + "/atomic.bin", patterns[0])
        ctx.metric("fixture_bytes", ATOMIC_SIZE)
        _verify(ctx, sid, root, manifest, "atomic_seed",
                request_options={"attempts": 1, "raise_transport": True, "timeout": 8})
        _atomic_evaluate(ctx, sid, *_atomic_workers(ctx, sid, root + "/atomic.bin", patterns))
        final = hashlib.shake_256(f"{nonce}:atomic-final".encode()).digest(ATOMIC_SIZE)
        _atomic_finish(ctx, sid, root, manifest, final)


@check("wf.files.stop_start", "files")
def stop_start(ctx):
    """Sparse/ordinary bytes, links and metadata survive two restarts around durable
    overwrite/append/truncate, atomic replacement, nested rename and unlink/recreation."""
    with _resources(ctx, 1):
        sid = _box(ctx)
        root, original = _seed(ctx, sid)
        _cycle(ctx, sid, "original")
        _verify(ctx, sid, root, original, "original_after_restart")
        changed = _mutate(ctx, sid, root, original, "resumed")
        _cycle(ctx, sid, "changed")
        _verify(ctx, sid, root, changed, "changed_after_restart")


@check("wf.files.fork_isolation", "files")
def fork_isolation(ctx):
    """Parent/child preserve sparse and ordinary bytes, links and exact path sets;
    each durable mutation leaves its peer unchanged, including after both restarts."""
    with _resources(ctx, 2) as snapshots:
        sid = _box(ctx)
        root, original = _seed(ctx, sid)
        child = _branch(ctx, sid, "fork", snapshots)
        _verify(ctx, sid, root, original, "source_after_fork")
        _verify(ctx, child, root, original, "child_after_fork")
        parent_state = _mutate(ctx, sid, root, original, "parent", [(child, original)])
        child_state = _mutate(ctx, child, root, original, "child", [(sid, parent_state)])
        for box, role in ((sid, "parent"), (child, "child")):
            _cycle(ctx, box, role)
            _verify(ctx, sid, root, parent_state, f"parent_after_{role}_restart",
                    absent=set(child_state) - set(parent_state))
            _verify(ctx, child, root, child_state, f"child_after_{role}_restart",
                    absent=set(parent_state) - set(child_state))


@check("wf.files.snapshot_clone", "files")
def snapshot_clone(ctx):
    """Named snapshot A clones A despite later source B; clone C and source B diverge;
    restoring A recovers deleted/renamed paths and removes B-only paths and bytes.
    Both branches are checked after rollback and restarts."""
    with _resources(ctx, 2) as snapshots:
        sid = _box(ctx)
        root, original = _seed(ctx, sid)
        snap = _snapshot(ctx, sid, snapshots)
        _verify(ctx, sid, root, original, "source_after_snapshot")
        parent_state = _mutate(ctx, sid, root, original, "source")
        child = _branch(ctx, sid, "clone", snapshots, snap)
        _verify(ctx, child, root, original, "clone_of_named_snapshot",
                absent=set(parent_state) - set(original))
        _verify(ctx, sid, root, parent_state, "source_after_clone")
        child_state = _mutate(ctx, child, root, original, "clone", [(sid, parent_state)])
        _cycle(ctx, child, "clone")
        _verify(ctx, child, root, child_state, "clone_after_restart",
                absent=set(parent_state) - set(child_state))
        _verify(ctx, sid, root, parent_state, "source_after_clone_restart",
                absent=set(child_state) - set(parent_state))
        restore(ctx, sid, snap)
        rolled_back_paths = (set(parent_state) | set(child_state)) - set(original)
        _verify(ctx, sid, root, original, "source_after_restore", absent=rolled_back_paths)
        _verify(ctx, child, root, child_state, "clone_after_source_restore",
                absent=set(parent_state) - set(child_state))
        _cycle(ctx, sid, "restored_source")
        _verify(ctx, sid, root, original, "source_after_restore_restart", absent=rolled_back_paths)
        _verify(ctx, child, root, child_state, "clone_after_source_restart",
                absent=set(parent_state) - set(child_state))
