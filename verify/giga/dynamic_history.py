"""Named multi-file disk history with one independently mutable historical clone.

The six curated histories own two or three snapshots and one temporary child.
Each verified generation has three entries and 660 logical bytes. Rename staging
briefly adds one 550-byte file: at most four entries and 1,210 bytes per root,
or 3,850 bytes across three snapshots, both guests, and staging. Ownership,
response validation, lifecycle waits and final cleanup remain OwnedFixture's.
"""
from __future__ import annotations

import hashlib


_PENDING = ".history-pending.bin"
_PUBLISHED = "published.bin"


def parameters():
    # Cover old/middle selection, both publication mechanisms, every encoding,
    # and each durability target without multiplying equivalent histories.
    for encoding, checkpoints, clone_index, publish, cycle in (
            ("binary", 2, 0, "rename", "parent"),
            ("utf8", 3, 0, "delete_recreate", "both"),
            ("binary", 3, 1, "rename", "child"),
            ("zeros", 3, 1, "delete_recreate", "parent"),
            ("lines", 3, 0, "rename", "both"),
            ("binary", 2, 0, "delete_recreate", "child")):
        yield {"encoding": encoding, "checkpoints": checkpoints,
               "clone_index": clone_index, "publish": publish, "cycle": cycle}


def _generation_names(params):
    return ["checkpoint-" + str(index) for index in range(params["checkpoints"])] + ["head", "parent", "child"]


def _framing(generation):
    return b"history-generation:" + generation.encode().ljust(16, b" ") + b"\n", b"\nEND\n"


def _record(generation, digest):
    return b"generation=" + generation.encode().ljust(16, b" ") + b"\nsha256=" + digest.encode() + b"\nbytes=550\n"


def _manifest(encoding, generation):
    import dynamic_cases as dynamic

    # Equal-length, distinct generations defeat metadata-only and wrong-head
    # copies. The client supplies both expected files independently of the guest.
    prefix, suffix = _framing(generation)
    payload = prefix + dynamic._bytes(encoding, 509) + suffix
    return {"": {"kind": "dir", "mode": 0o750},
            _PUBLISHED: {"kind": "file", "mode": 0o640, "data": payload},
            generation + ".record": {"kind": "file", "mode": 0o600,
                                     "data": _record(generation, hashlib.sha256(payload).hexdigest())}}


def _semantic_manifest(encoding, generation):
    import dynamic_cases as dynamic

    prefix, suffix = _framing(generation)
    pattern = dynamic._pattern(encoding)
    # Compute the record operand incrementally; catalog construction never
    # calls _bytes or retains a materialized generation payload.
    digest = hashlib.sha256(prefix)
    for offset in range(0, 509, len(pattern)):
        digest.update(pattern[:min(len(pattern), 509 - offset)])
    digest.update(suffix)
    return {"": {"kind": "dir", "mode": 0o750},
            _PUBLISHED: {"kind": "file", "mode": 0o640,
                         "data": {"prefix_hex": prefix.hex(), "pattern_hex": pattern.hex(),
                                  "pattern_bytes": 509, "suffix_hex": suffix.hex()}},
            generation + ".record": {"kind": "file", "mode": 0o600,
                                     "data": {"prefix_hex": (b"generation=" + generation.encode().ljust(16, b" ")
                                                              + b"\nsha256=").hex(),
                                              "sha256_ascii": digest.hexdigest(),
                                              "suffix_hex": b"\nbytes=550\n".hex()}}}


def _plan(params):
    generations = _generation_names(params)[:-3]
    steps = [{"operation": "seed", "target": "parent", "state": generations[0]},
             {"operation": "verify", "target": "parent", "state": generations[0]},
             {"operation": "snapshot", "target": "parent", "checkpoint": generations[0]}]
    previous = generations[0]
    for name in [*generations[1:], "head"]:
        steps.extend([
            {"operation": "publish", "target": "parent", "before": previous,
             "state": name, "transition": params["publish"]},
            {"operation": "verify", "target": "parent", "state": name}])
        if name != "head":
            steps.append({"operation": "snapshot", "target": "parent", "checkpoint": name})
        previous = name
    selected = generations[params["clone_index"]]
    restored = generations[(params["clone_index"] + 1) % len(generations)]
    steps.extend([
        {"operation": "clone", "target": "parent", "checkpoint": selected},
        {"operation": "verify", "target": "child", "state": selected},
        {"operation": "verify", "target": "parent", "state": "head"},
        {"operation": "publish", "target": "parent", "before": "head",
         "state": "parent", "transition": params["publish"]},
        {"operation": "verify", "target": "parent", "state": "parent"},
        {"operation": "verify", "target": "child", "state": selected},
        {"operation": "publish", "target": "child", "before": selected,
         "state": "child", "transition": params["publish"]},
        {"operation": "verify", "target": "child", "state": "child"},
        {"operation": "verify", "target": "parent", "state": "parent"},
        {"operation": "restore", "target": "parent", "checkpoint": restored},
        {"operation": "verify", "target": "parent", "state": restored},
        {"operation": "verify", "target": "child", "state": "child"}])
    targets = ("parent", "child") if params["cycle"] == "both" else (params["cycle"],)
    for target in targets:
        steps.extend([
            {"operation": "cycle", "target": target},
            {"operation": "verify", "target": "parent", "state": restored},
            {"operation": "verify", "target": "child", "state": "child"}])
    return steps


def semantic_inputs(params):
    states = {name: _semantic_manifest(params["encoding"], name) for name in _generation_names(params)}
    steps = _plan(params)
    operations = []
    for step in steps:
        operation = dict(step)
        if step["operation"] in ("seed", "publish"):
            operation["fsync"] = [_PUBLISHED, step["state"] + ".record", ""]
        if step["operation"] == "publish":
            operation["remove_record"] = step["before"] + ".record"
            operation["publish"] = ({"put": _PENDING, "replace": [_PENDING, _PUBLISHED]}
                                    if step["transition"] == "rename" else
                                    {"unlink": _PUBLISHED, "create_exclusive": _PUBLISHED})
        operations.append(operation)
    return {"states": states, "operations": operations}


def _sync(fixture, sid, generation):
    paths = [fixture.root + "/" + _PUBLISHED, fixture.root + "/" + generation + ".record", fixture.root]
    fixture.guest(sid, "import json,os\n" + f"paths={paths!r}\n"
                  "for path in paths:\n"
                  " fd=os.open(path,os.O_RDONLY)\n"
                  " try: os.fsync(fd)\n"
                  " finally: os.close(fd)\nprint(json.dumps(True))")


def _publish(fixture, sid, before, generation, manifest, transition):
    published = fixture.root + "/" + _PUBLISHED
    entry = manifest[_PUBLISHED]
    source = "import json,os\n" + f"published={published!r}\n"
    if transition == "rename":
        pending = fixture.root + "/" + _PENDING
        fixture.put(sid, pending, entry["data"], entry["mode"])
        source += f"os.replace({pending!r},published)\n"
    else:
        source += ("os.unlink(published)\n"
                   "with open(published,'xb',buffering=0) as stream:\n"
                   f" stream.write({entry['data']!r}); os.fsync(stream.fileno())\n"
                   f"os.chmod(published,{entry['mode']})\n")
    source += f"os.unlink({fixture.root + '/' + before + '.record'!r})\nprint(json.dumps(True))"
    fixture.guest(sid, source)
    record = generation + ".record"
    fixture.put(sid, fixture.root + "/" + record, manifest[record]["data"], manifest[record]["mode"])
    _sync(fixture, sid, generation)


def run(fixture, sid, params):
    """Execute the same bounded history on owned real guests or the local model.

    The caller resets the parent's owned root and cleans every owned snapshot,
    child and root, including on failures. No lifecycle API is bypassed here.
    """
    import dynamic_cases as dynamic

    manifests = {name: _manifest(params["encoding"], name) for name in _generation_names(params)}
    steps = _plan(params)
    guests, snapshots = {"parent": sid}, {}
    for step in steps:
        target = guests[step["target"]]
        operation = step["operation"]
        if operation == "seed":
            for path, entry in manifests[step["state"]].items():
                if entry["kind"] == "file":
                    fixture.put(target, fixture.root + "/" + path, entry["data"], entry["mode"])
            _sync(fixture, target, step["state"])
        elif operation == "publish":
            _publish(fixture, target, step["before"], step["state"],
                     manifests[step["state"]], step["transition"])
        elif operation == "verify":
            fixture.verify(target, manifests[step["state"]])
        elif operation == "snapshot":
            snapshots[step["checkpoint"]] = fixture.snapshot(target)
        elif operation == "clone":
            guests["child"] = fixture.branch(target, "clone", snapshots[step["checkpoint"]])
        elif operation == "restore":
            fixture.restore(target, snapshots[step["checkpoint"]])
        elif operation == "cycle":
            fixture.cycle(target)
        else:
            raise dynamic.Incomplete("history_operation")
