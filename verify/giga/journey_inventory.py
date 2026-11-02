"""Canonical product journeys, not execution evidence or native benchmark oracles.

Only the credential-free TypeScript registry export supplies definitions. This
observer never reads run stores, target credentials, CLI profiles or env files.
Its source digest is display provenance, not a replacement for a frozen run's
source/instrument/catalog identity. Receipt qualification belongs to its producer.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import threading

_SOURCE = "tests/test.ts"
# The registry's only local static import must invalidate the export cache too.
_SOURCE_FILES = (_SOURCE, "tests/catalog.ts")
_SCOPE = ("Canonical product journey and suite definitions, not live certification. "
          "Recorder availability means a mapping exists, not an observed recording or execution.")
_CACHE = {}
_LOCK = threading.Lock()
_MAX_EXPORT_BYTES = 2 * 1024 * 1024


def _signature(path):
    try:
        stat = path.stat()
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns
    except OSError:
        return None


def _identity(root):
    sources = tuple(_signature(root / relative) for relative in _SOURCE_FILES)
    executable = shutil.which("bun")
    tool_path = Path(executable).absolute() if executable else None
    tool = (str(tool_path), _signature(tool_path)) if tool_path is not None else None
    return sources, tool


def _unavailable(source, reason):
    return {"schema_version": 1, "availability": "unavailable", "source": source,
            "scope": _SCOPE, "reason": reason, "rows": [], "suites": []}


def _require(condition, reason):
    if not condition:
        raise ValueError(reason)


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 8192


def _strings(value, minimum=0):
    return (isinstance(value, list) and len(value) >= minimum
            and all(_text(item) for item in value) and len(value) == len(set(value)))


def _object(pairs):
    value = {}
    for key, item in pairs:
        _require(key not in value, "Journey registry export contains duplicate JSON fields.")
        value[key] = item
    return value


def _invalid_constant(_value):
    raise ValueError("Journey registry export contains a non-finite JSON value.")


def _recorder_steps(value):
    if not isinstance(value, list):
        return False
    for step in value:
        if not isinstance(step, dict) or not _text(step.get("caption")):
            return False
        action = step.get("action")
        if action == "login":
            if set(step) != {"action", "caption"}:
                return False
        elif action == "goto":
            if set(step) != {"action", "caption", "path"} or not _text(step["path"]):
                return False
        elif action in ("click", "expect"):
            if set(step) != {"action", "caption", "selector"} or not _text(step["selector"]):
                return False
        else:
            return False
    return True


def _validate(value, source):
    _require(isinstance(value, dict)
             and set(value) == {"schema_version", "availability", "source", "scope", "rows", "suites"}
             and type(value.get("schema_version")) is int and value["schema_version"] == 1
             and value["availability"] == "available" and _text(value["scope"]),
             "Journey registry export has an invalid v1 envelope.")
    _require(value["source"] == source,
             "Journey registry export does not match the current canonical source SHA256.")
    _require(isinstance(value["suites"], list) and bool(value["suites"])
             and isinstance(value["rows"], list) and bool(value["rows"]),
             "Journey registry export is missing canonical journeys or suites.")
    suite_ids = set()
    for suite in value["suites"]:
        _require(isinstance(suite, dict)
                 and set(suite) == {"id", "tier", "description", "command", "cwd"}
                 and _text(suite["id"]) and suite["id"] not in suite_ids
                 and suite["tier"] in ("offline", "integration", "development", "manual")
                 and _text(suite["description"])
                 and isinstance(suite["command"], list) and bool(suite["command"])
                 and all(_text(token) for token in suite["command"]),
                 "Journey registry export contains an invalid or duplicate suite.")
        cwd = suite["cwd"]
        _require(cwd is None or (_text(cwd) and not PurePosixPath(cwd).is_absolute()
                                and ".." not in PurePosixPath(cwd).parts),
                 "Journey registry export contains an invalid suite working directory.")
        suite_ids.add(suite["id"])
    journey_ids = set()
    for row in value["rows"]:
        _require(isinstance(row, dict)
                 and set(row) == {"id", "journey", "surfaces", "suites", "edge_cases", "gap",
                                  "recorder_available", "recorder_steps", "status", "evidence"}
                 and _text(row["id"]) and row["id"] not in journey_ids and _text(row["journey"])
                 and _strings(row["surfaces"], 1) and _strings(row["suites"], 1)
                 and set(row["suites"]) <= suite_ids and _strings(row["edge_cases"], 3)
                 and (row["gap"] is None or _text(row["gap"]))
                 and type(row["recorder_available"]) is bool
                 and _recorder_steps(row["recorder_steps"])
                 and row["recorder_available"] == bool(row["recorder_steps"])
                 and ("web" not in row["surfaces"] or row["recorder_available"])
                 and row["status"] == "UNPROVEN",
                 "Journey registry export contains an invalid or duplicate journey definition.")
        evidence = row["evidence"]
        _require(isinstance(evidence, dict) and set(evidence) == {"availability", "reason"}
                 and evidence["availability"] == "unavailable" and _text(evidence["reason"]),
                 "Journey registry definitions cannot claim execution evidence.")
        journey_ids.add(row["id"])
    return value


def _export(root, source, tool):
    if tool is None or tool[1] is None:
        return _unavailable(source, "Bun is unavailable; the canonical journey registry cannot be exported.")
    try:
        result = subprocess.run(
            [tool[0], "--no-env-file", _SOURCE, "inventory"], cwd=root,
            # Never inherit QA keys, BUN_OPTIONS/preloads, HOME or personal profiles.
            env={"PATH": os.defpath, "NO_COLOR": "1", "DO_NOT_TRACK": "1",
                 "BUN_RUNTIME_TRANSPILER_CACHE_PATH": "0"},
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=15, check=False,
        )
    except subprocess.TimeoutExpired:
        return _unavailable(source, "Canonical journey registry export timed out.")
    except OSError:
        return _unavailable(source, "Bun could not execute the canonical journey registry export.")
    if result.returncode != 0:
        return _unavailable(source, "Canonical journey registry export failed; no definitions are certified.")
    if not result.stdout or len(result.stdout) > _MAX_EXPORT_BYTES:
        return _unavailable(source, "Canonical journey registry export is empty or exceeds its size limit.")
    try:
        value = json.loads(result.stdout, object_pairs_hook=_object, parse_constant=_invalid_constant)
        return _validate(value, source)
    except (UnicodeError, ValueError, TypeError, KeyError, RecursionError):
        # Do not echo stdout/stderr or parser errors: malformed output is untrusted.
        return _unavailable(source, "Canonical journey registry export is malformed or source-inconsistent.")


def inventory(repo_root):
    """Return owned v1 journey data, exporting once per source/tool disk identity.

    Both successful and unavailable exports are cached; unchanged frequent panel
    polls never launch Bun. Source/import/tool changes invalidate that cache.
    Empty unavailable rows are an explicit failure to discover definitions, never
    an available empty registry or a passing substitute for missing QA receipts.
    """
    source = {"path": _SOURCE, "sha256": ""}
    try:
        root = Path(repo_root).resolve()
    except (OSError, RuntimeError, TypeError, ValueError):
        return _unavailable(source, "Canonical journey repository path is unavailable.")
    key = str(root)
    with _LOCK:
        identity = _identity(root)
        cached = _CACHE.get(key)
        if cached is not None and cached[0] == identity:
            return copy.deepcopy(cached[1])
        try:
            source["sha256"] = hashlib.sha256((root / _SOURCE).read_bytes()).hexdigest()
        except OSError:
            value = _unavailable(source, "Canonical journey source is unavailable.")
        else:
            if any(signature is None for signature in identity[0]):
                value = _unavailable(source, "Canonical journey source or static import is unavailable.")
            else:
                value = _export(root, source, identity[1])
            if _identity(root) != identity:
                value = _unavailable(source, "Canonical journey source or Bun changed during export; retry discovery.")
        if key not in _CACHE and len(_CACHE) >= 8:
            _CACHE.pop(next(iter(_CACHE)))
        _CACHE[key] = (identity, value)
        return copy.deepcopy(value)
