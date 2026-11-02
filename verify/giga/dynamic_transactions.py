"""Bounded atomic-publication journeys with independent client state oracles.

A reader holds an old inode across replacement while also opening the published
path. Barriers, not timing, establish the pre-publication and committed phases.
The single guest process owns and joins its reader; fixture calls stay serial.
"""
import hashlib
import json
from urllib.parse import quote


PUBLICATION_PATHS = ("plain.bin", "层 one/quote' semi; $.bin")
PAYLOAD_BYTES = 4097
RACING_READS = 16
READ_CAP = 32769
BARRIER_SECONDS = 5
GUEST_SECONDS = 12
MODES = (0o600, 0o640, 0o700, 0o644)


def parameters():
    # Each recipe adds a risk: one atomic replacement; a multi-head UTF-8
    # chain; a zero-heavy rollback; rollback to intermediate historical heads;
    # one line/NUL deletion; repeated deletion/recreation on a quoted path.
    recipes = (
        ("binary", PUBLICATION_PATHS[0], "publish_chain", 2),
        ("utf8", PUBLICATION_PATHS[1], "publish_chain", 4),
        ("zeros", PUBLICATION_PATHS[0], "rollback_chain", 2),
        ("binary", PUBLICATION_PATHS[1], "rollback_chain", 4),
        ("lines", PUBLICATION_PATHS[0], "delete_recreate_chain", 2),
        ("utf8", PUBLICATION_PATHS[1], "delete_recreate_chain", 4),
    )
    for encoding, path, sequence, generations in recipes:
        yield {"encoding": encoding, "path": path, "sequence": sequence,
               "generations": generations}


def _generation_specs(params):
    import dynamic_cases as dynamic

    pattern_hex = dynamic._pattern(params["encoding"]).hex()
    result = []
    for index in range(params["generations"]):
        prefix = f"begin generation {index:02d}\r\n".encode()
        suffix = f"\r\nend generation {index:02d}".encode()
        result.append({"prefix_hex": prefix.hex(), "suffix_hex": suffix.hex(),
                       "body": {"pattern_hex": pattern_hex,
                                "bytes": PAYLOAD_BYTES - len(prefix) - len(suffix)},
                       "mode": MODES[index]})
    return result


def _generations(params):
    result = []
    for spec in _generation_specs(params):
        pattern = bytes.fromhex(spec["body"]["pattern_hex"])
        size = spec["body"]["bytes"]
        body = (pattern * ((size + len(pattern) - 1) // len(pattern)))[:size]
        result.append({"data": bytes.fromhex(spec["prefix_hex"]) + body +
                       bytes.fromhex(spec["suffix_hex"]), "mode": spec["mode"]})
    return result


def _plan(params):
    steps = []
    for index in range(1, params["generations"]):
        steps.extend([{"operation": "stage", "generation": index},
                      {"operation": "publish", "old": index - 1, "generation": index}])
        if params["sequence"] == "rollback_chain":
            steps.extend([{"operation": "stage", "generation": index - 1},
                          {"operation": "rollback", "old": index, "generation": index - 1},
                          {"operation": "stage", "generation": index},
                          {"operation": "republish", "old": index - 1, "generation": index}])
        elif params["sequence"] == "delete_recreate_chain":
            steps.extend([{"operation": "delete", "generation": index},
                          {"operation": "recreate", "generation": index}])
    return steps


def semantic_inputs(params):
    generations = _generation_specs(params)
    parent = params["path"].rsplit("/", 1)[0] if "/" in params["path"] else None
    result = {"root_mode": 0o750,
            "directories": [] if parent is None else [{"path": parent, "mode": 0o750}],
            "live_path": params["path"], "staged_path": params["path"] + ".pending",
            "generations": generations,
            "initial_operations": ["verify_directories", "api_seed_generation_0", "verify_full"],
            "steps": _plan(params),
            "stage_oracle": "inventory_modes_sizes_and_full_api_bytes",
            "publication_oracle": {"before_reads": 1, "racing_reads": RACING_READS,
                                   "pinned_reads": 1, "after_reads": 1,
                                   "pinned_prefix_bytes": PAYLOAD_BYTES // 2,
                                   "pinned_read": "unbuffered_prefix_before_and_suffix_after_commit",
                                   "read_cap": READ_CAP, "barrier_seconds": BARRIER_SECONDS,
                                   "guest_deadline_seconds": GUEST_SECONDS,
                                   "commit": "replace_then_fsync_parent",
                                   "allowed_racing": "exact_old_or_new_bytes_and_inode_mode",
                                   "post_commit": "exact_new_path_and_old_pinned_inode",
                                   "post_oracle": "inventory_modes_sizes_and_full_api_bytes"}}
    if params["sequence"] == "delete_recreate_chain":
        result["deletion_oracle"] = "empty_leaf_inventory_and_api_404"
        result["recreation"] = "api_put_exact_generation_bytes_and_mode_then_verify_full"
    return result


def _summary(entry):
    return {"bytes": len(entry["data"]), "sha256": hashlib.sha256(entry["data"]).hexdigest(),
            "mode": entry["mode"]}


def _publication_source(live, staged):
    # No expected bytes or digests enter the guest: every returned digest comes
    # from an actual descriptor read. A process alarm also terminates a stuck
    # reader before this exec can leave a worker behind.
    return ("import hashlib,json,os,signal,stat,threading\n"
            f"live={live!r}\nstaged={staged!r}\n"
            f"read_cap={READ_CAP}\npin_split={PAYLOAD_BYTES // 2}\n"
            f"racing_reads={RACING_READS}\nwait_seconds={BARRIER_SECONDS}\n"
            f"signal.signal(signal.SIGALRM,lambda *args:os._exit(70))\nsignal.alarm({GUEST_SECONDS})\n" +
            '''gate=threading.Barrier(2,timeout=wait_seconds)
committed=threading.Event()
observations={phase:[] for phase in ('before','racing','pinned','after')}
errors={'reader':0,'writer':0}
def digest(data,mode):
 return (len(data),hashlib.sha256(data).hexdigest(),mode)
def sample():
 with open(live,'rb') as handle:
  return digest(handle.read(read_cap),stat.S_IMODE(os.fstat(handle.fileno()).st_mode))
def transaction_reader():
 try:
  with open(live,'rb',buffering=0) as pinned:
   prefix=pinned.read(pin_split)
   observations['before'].append(sample())
   gate.wait()
   for index in range(racing_reads):
    observations['racing'].append(sample())
   if not committed.wait(wait_seconds):
    raise TimeoutError()
   observations['pinned'].append(digest(prefix+pinned.read(read_cap),stat.S_IMODE(os.fstat(pinned.fileno()).st_mode)))
   observations['after'].append(sample())
 except BaseException:
  errors['reader']+=1
  gate.abort()
reader=threading.Thread(target=transaction_reader)
reader.start()
try:
 gate.wait()
 os.replace(staged,live)
 directory=os.open(os.path.dirname(live),os.O_RDONLY)
 try:
  os.fsync(directory)
 finally:
  os.close(directory)
except BaseException:
 errors['writer']+=1
 gate.abort()
finally:
 committed.set()
 reader.join(wait_seconds)
 if reader.is_alive():
  os._exit(70)
signal.alarm(0)
result={'errors':errors}
for phase,values in observations.items():
 counts={}
 for value in values:
  counts[value]=counts.get(value,0)+1
 result[phase]=[{'bytes':value[0],'sha256':value[1],'mode':value[2],'count':count}
                for value,count in sorted(counts.items())]
print(json.dumps(result,sort_keys=True))
''')


def _valid_histogram(rows, allowed, count):
    if not isinstance(rows, list) or not 1 <= len(rows) <= len(allowed):
        return False
    total, seen = 0, set()
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"bytes", "sha256", "mode", "count"}:
            return False
        if (type(row["bytes"]) is not int or type(row["mode"]) is not int or
                type(row["count"]) is not int or not 1 <= row["count"] <= count):
            return False
        value = {key: row[key] for key in ("bytes", "sha256", "mode")}
        if value not in allowed:
            return False
        identity = (row["bytes"], row["sha256"], row["mode"])
        if identity in seen:
            return False
        seen.add(identity)
        total += row["count"]
    return total == count


def _publish(fixture, sid, live, staged, old, new, operation):
    import dynamic_cases as dynamic

    observed = fixture.guest(sid, _publication_source(live, staged))
    old_summary, new_summary = _summary(old), _summary(new)
    expected = {"old": old_summary, "new": new_summary,
                "phase_counts": {"before": 1, "racing": RACING_READS, "pinned": 1, "after": 1}}
    evidence = dynamic._content_summary(json.dumps(observed, sort_keys=True).encode())
    if (isinstance(observed, dict) and isinstance(observed.get("errors"), dict) and
            any(type(value) is int and value > 0 for value in observed["errors"].values())):
        raise dynamic.Incomplete("transaction_observation_incomplete",
                                 evidence={"operation": operation, "observed": evidence})
    valid = (isinstance(observed, dict) and
             set(observed) == {"errors", "before", "racing", "pinned", "after"} and
             observed["errors"] == {"reader": 0, "writer": 0} and
             all(type(value) is int for value in observed["errors"].values()) and
             _valid_histogram(observed["before"], [old_summary], 1) and
             _valid_histogram(observed["racing"], [old_summary, new_summary], RACING_READS) and
             _valid_histogram(observed["pinned"], [old_summary], 1) and
             _valid_histogram(observed["after"], [new_summary], 1))
    if not valid:
        raise dynamic.Mismatch("transaction_observation", operation=operation,
                               expected=expected, observed=evidence)
    fixture.observe({"kind": "transaction_observation", "operation": operation, "observed": observed})
    fixture.metrics["verified_checkpoints"] = fixture.metrics.get("verified_checkpoints", 0) + 1
    fixture.metrics["transaction_publications"] = fixture.metrics.get("transaction_publications", 0) + 1
    fixture.metrics["transaction_observations"] = fixture.metrics.get("transaction_observations", 0) + RACING_READS + 3


def _verify_absent(fixture, sid, path):
    import dynamic_cases as dynamic

    code, body, _ = fixture.raw(sid, "GET", "?path=" + quote(path, safe=""))
    if code != 404:
        raise dynamic.Mismatch("transaction_deleted_path", operation="read_deleted_path",
                               expected={"http": 404},
                               observed={"http": code, "body": dynamic._content_summary(body)})
    fixture.metrics["verified_checkpoints"] = fixture.metrics.get("verified_checkpoints", 0) + 1


def run(fixture, sid, params):
    import dynamic_cases as dynamic

    generations = _generations(params)
    live_rel, staged_rel = params["path"], params["path"] + ".pending"
    live, staged = fixture.root + "/" + live_rel, fixture.root + "/" + staged_rel
    manifest = {"": {"kind": "dir", "mode": 0o750}}
    if "/" in live_rel:
        parent = live_rel.rsplit("/", 1)[0]
        fixture.guest(sid, "import json,os,stat\n" + f"path={fixture.root + '/' + parent!r}\n"
                      "os.mkdir(path,0o750); os.chmod(path,0o750)\n"
                      "print(json.dumps({'mode':stat.S_IMODE(os.stat(path).st_mode)}))")
        manifest[parent] = {"kind": "dir", "mode": 0o750}
    fixture.verify(sid, manifest)
    fixture.put(sid, live, generations[0]["data"], generations[0]["mode"])
    manifest[live_rel] = {"kind": "file", **generations[0]}
    fixture.verify(sid, manifest)
    for step in _plan(params):
        operation = step["operation"]
        generation = generations[step["generation"]]
        if operation == "stage":
            fixture.put(sid, staged, generation["data"], generation["mode"])
            manifest[staged_rel] = {"kind": "file", **generation}
        elif operation in ("publish", "rollback", "republish"):
            _publish(fixture, sid, live, staged, generations[step["old"]], generation, operation)
            del manifest[staged_rel]
            manifest[live_rel] = {"kind": "file", **generation}
        elif operation == "delete":
            observed = fixture.guest(sid, "import json,os\n" + f"path={live!r}\n"
                                     "os.unlink(path)\n"
                                     "print(json.dumps({'leaf_entries':len(os.listdir(os.path.dirname(path)))}))")
            if observed != {"leaf_entries": 0}:
                raise dynamic.Mismatch("transaction_delete_inventory", operation="delete",
                                       expected={"leaf_entries": 0},
                                       observed=dynamic._content_summary(json.dumps(observed, sort_keys=True).encode()))
            del manifest[live_rel]
        elif operation == "recreate":
            fixture.put(sid, live, generation["data"], generation["mode"])
            manifest[live_rel] = {"kind": "file", **generation}
        fixture.verify(sid, manifest)
        if operation == "delete":
            _verify_absent(fixture, sid, live)
