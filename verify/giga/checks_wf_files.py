"""Bounded, client-oracled file journeys, repeatable as correctness victims under load.

Run only in Development's dedicated QA org (PT_QA_API_KEY must match the target)
or an explicitly isolated target (meta.file_workflow_isolated=true); never Production.
Each run owns a fresh namespace and at most two 1-CPU/1-GiB guests (template minima
still apply). Expected bytes, paths, modes and link relationships live in the client,
not a checksum file copied with the guest. ~130 KiB exercises multiple disk blocks;
this is not a throughput, sparse-file, remote-eviction, volume or crash-consistency test.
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
from contextlib import contextmanager
from urllib.parse import urlsplit

import gutil as g
from checks_deep_files import _get, _put
from checks_deep_snapshot import restore
from core import Fail, Skip, check, clock

BINARY_SIZE = 128 * 1024 + 17
SHAPE = (1, 1024, 10)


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


def _manifest(nonce):
    """All expected values originate here, before any guest read."""
    def file(data, mode=0o640):
        return {"kind": "file", "mode": mode, "data": data}

    return {
        "": {"kind": "dir", "mode": 0o750},
        "nested": {"kind": "dir", "mode": 0o750},
        "nested/层 one": {"kind": "dir", "mode": 0o750},
        "nested/层 one/深": {"kind": "dir", "mode": 0o750},
        "binary.bin": file(hashlib.shake_256(f"{nonce}:binary".encode()).digest(BINARY_SIZE), 0o600),
        "empty": file(b"", 0o600),
        "notes.txt": file(f"{nonce}: original\nsecond line\r\nnaïve λ 雪\n".encode()),
        "nested/层 one/深/-λ file.txt": file(f"{nonce}: nested unicode and spaces\n".encode()),
        "run.sh": file(f"#!/bin/sh\nprintf '%s\\n' '{nonce}'\n".encode(), 0o755),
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
        if ent["kind"] == "file":
            _put(ctx, sid, root + "/" + rel, ent["data"], mode=f"{ent['mode']:04o}")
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


def _lost(ctx, sid, stage, detail):
    ctx.metric("state_loss", 1)
    raise Fail(f"SEVERITY-1 state loss: {sid} {stage}: {detail}")


def _verify(ctx, sid, root, manifest, stage):
    t0 = clock()
    bad = _metadata_differences(manifest, _inventory(ctx, sid, root))
    if bad:
        _lost(ctx, sid, stage, f"{root}: " + "; ".join(bad[:5]))
    reads = {p: e["data"] for p, e in manifest.items() if e["kind"] == "file"}
    for rel, ent in manifest.items():
        if ent["kind"] == "link" and ent["target"] != "missing-target":
            target = ent["target"].removeprefix(root + "/")
            reads[rel] = manifest[target]["data"]
    for rel, expected in reads.items():
        code, data, _, _ = _get(ctx, sid, root + "/" + rel, expect=None)
        if code == 404:
            _lost(ctx, sid, stage, f"{root}/{rel} disappeared during read")
        if code != 200:
            raise Fail(f"{sid} {stage}: GET {root}/{rel} -> HTTP {code}: {data[:120]!r}")
        if data != expected:
            offset = next((i for i, (a, b) in enumerate(zip(data, expected)) if a != b), min(len(data), len(expected)))
            _lost(ctx, sid, stage, f"{root}/{rel}: wrong bytes at offset {offset}; size {len(data)} wanted {len(expected)}; "
                  f"sha256 {hashlib.sha256(data).hexdigest()} wanted {hashlib.sha256(expected).hexdigest()}")
    ctx.time(f"verify_{stage}", (clock() - t0) * 1000)
    ctx.metric("verified_checkpoints", ctx.metrics.get("verified_checkpoints", 0) + 1)


def _mutate(ctx, sid, root, before, role, unchanged=()):
    """Expected deltas are computed from client bytes; every operation gets a checkpoint."""
    manifest = copy.deepcopy(before)

    def checkpoint(operation):
        _verify(ctx, sid, root, manifest, f"{role}_{operation}")
        for peer, expected in unchanged:
            _verify(ctx, peer, root, expected, f"unchanged_after_{role}_{operation}")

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
    try:
        yield snapshots
    except Skip as e:
        raise Fail(f"file workflow incomplete after setup: {e}") from e
    finally:
        primary = sys.exc_info()[1]
        errors = []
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


def _box(ctx):
    sid, _ = ctx.create(template=ctx.t.meta.get("proc_template") or None, shape=SHAPE)
    ctx.wait_state(sid, {"running"}, timeout=180)
    if not g.has(ctx, sid, "python3"):
        raise Fail("file preservation fixture needs a Python 3 guest template; no journey was proved")
    return sid


@check("wf.files.stop_start", "files")
def stop_start(ctx):
    """Client-owned binary/empty/text/nested-unicode bytes and modes/links survive stop/start,
    then overwrite, append, truncate and fsync checkpoints, then another stop/start."""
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
    """Fork preserves client bytes/metadata; parent and child independently overwrite/append/
    truncate/repoint links, never leaking a change to the peer, including across both restarts."""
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
            _verify(ctx, sid, root, parent_state, f"parent_after_{role}_restart")
            _verify(ctx, child, root, child_state, f"child_after_{role}_restart")


@check("wf.files.snapshot_clone", "files")
def snapshot_clone(ctx):
    """Named snapshot A clones A despite later source B; clone C and source B diverge;
    restoring source to A removes B-only paths and metadata, with both branches restart-durable."""
    with _resources(ctx, 2) as snapshots:
        sid = _box(ctx)
        root, original = _seed(ctx, sid)
        snap = _snapshot(ctx, sid, snapshots)
        _verify(ctx, sid, root, original, "source_after_snapshot")
        parent_state = _mutate(ctx, sid, root, original, "source")
        child = _branch(ctx, sid, "clone", snapshots, snap)
        _verify(ctx, child, root, original, "clone_of_named_snapshot")
        _verify(ctx, sid, root, parent_state, "source_after_clone")
        child_state = _mutate(ctx, child, root, original, "clone", [(sid, parent_state)])
        _cycle(ctx, child, "clone")
        _verify(ctx, child, root, child_state, "clone_after_restart")
        _verify(ctx, sid, root, parent_state, "source_after_clone_restart")
        restore(ctx, sid, snap)
        _verify(ctx, sid, root, original, "source_after_restore")
        _verify(ctx, child, root, child_state, "clone_after_source_restore")
        _cycle(ctx, sid, "restored_source")
        _verify(ctx, sid, root, original, "source_after_restore_restart")
        _verify(ctx, child, root, child_state, "clone_after_source_restart")
