"""Volumes — named, versioned filesystems that outlive any sandbox.

A mount is a working copy. In a ``drive`` volume (the default) it syncs on its
own: writes are committed every few seconds, others' commits arrive within
seconds, and a file two writers changed keeps both versions. In a ``git``
volume nothing moves until you commit and pull, and the last writer wins per
file. Every commit is a version you can tag, restore or fork::

    vol = pt.volumes.open("data")                       # get or create
    vol.files.write("/config.json", b"{}")
    sbx = pt.sandboxes.create(template="base", volumes={
        "/data": vol,
        "/ref": other.subdir("/users/42").read_only(),
    })
    sbx.volumes.get("/data").commit()                   # durable in S3 on return

File calls need no sandbox: they are served by the volume's gateway host.
Both the sync and the async (``platinum.aio``) surfaces live here so the wire
shapes and the upload planner are defined once.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import random
import re
import stat as _stat
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
from typing import Any, AsyncIterator, BinaryIO, Callable, Dict, Iterator, List, Optional, Tuple, Union
from urllib.parse import quote

from . import (
    CommitFailedError,
    ConflictError,
    NotFoundError,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    RateLimitError,
    ValidationError,
    _error_from_response,
    _resource_id_segment,
)

#: Volume block size and upload chunk size: 1 MiB.
VOLUME_BLOCK_SIZE = 1_048_576
#: Largest body ``files.write`` sends as one request; anything bigger goes
#: through the upload protocol (1 MiB blocks, each retried on its own). One
#: request has to finish inside the edge's ~100 s origin timeout, which 8 MiB
#: does down to ~100 KB/s. The server itself accepts up to 64 MiB.
VOLUME_MAX_PUT_BYTES = 8 * 1_048_576
_PLAN_MAX_FILES = 10_000
_PLAN_MAX_BLOCKS = 1_000_000
_BLOCK_PUT_CONCURRENCY = 16
_COMMIT_RETRIES = 3
#: Attempts per block (and per refused plan or commit call) before an upload gives up.
_UPLOAD_RETRIES = 8
_RETRY_WAIT_CAP_S = 30.0
#: How long a plan waits, in all, for one of the org's upload slots to free up.
_PLAN_WAIT_BUDGET_S = 600.0
#: Blocks in flight before the link's speed is known.
_SLOW_START_BLOCKS = 4
#: Aim for each block to take about this long, so a slow link runs fewer at once.
_TARGET_BLOCK_S = 20.0
_BLOCK_TIMEOUT_MIN_S = 60.0
_BLOCK_TIMEOUT_MAX_S = 300.0
_TEMP_HEARTBEAT_S = 30.0
_LONG_CALL_S = 180.0
#: How long ``SandboxVolume.commit()`` waits, in all, for a commit still running.
_COMMIT_WAIT_BUDGET_S = 15 * 60.0
#: Seconds one commit request asks the server to wait before it answers 202 (the server caps it).
_COMMIT_POLL_WAIT_S = 20
#: One publish request: a server that does not answer 202 holds it up to 55 s.
_PUBLISH_CALL_S = 70.0
#: Between two looks at a mount whose detach outlived its request.
_DETACH_POLL_S = 2.0

_VOLUME_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")
_VOLUME_ID = re.compile(r"^vol_[0-9A-HJKMNP-TV-Z]{26}$")
# Commit ids, tags and ``head``. Tags are at most 63 characters on the server.
_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")

_Data = Union[bytes, bytearray, memoryview, str]
_Buf = Union[bytes, memoryview]


def _as_buf(src: Union[bytes, bytearray, memoryview]) -> _Buf:
    """The caller's bytes without a copy: a 1 GiB bytearray must not become
    2 GiB. Blocks are sliced and copied 1 MiB at a time when sent."""
    if isinstance(src, bytes):
        return src
    mv = memoryview(src)
    return mv if mv.format == "B" and mv.ndim == 1 else mv.cast("B")


# ───────────────────────── helpers ─────────────────────────


def _bad(message: str, field: str) -> ValidationError:
    return ValidationError(0, {"field": field}, message, "bad_request")


def _wait_path(base: str, mount_id: Optional[str]) -> str:
    return f"{base}/mounts/{_resource_id_segment(mount_id, 'mount id')}/wait" if mount_id else f"{base}/wait"


def _s3_credential_body(volume: Optional[str], prefix: Optional[str], access: Optional[str], ttl_seconds: Optional[int],
                        max_object_bytes: Optional[int], content_types: Optional[List[str]]) -> Dict[str, Any]:
    body: Dict[str, Any] = {}
    for k, v in (("volume", volume), ("prefix", prefix), ("access", access), ("ttl_seconds", ttl_seconds),
                 ("max_object_bytes", max_object_bytes), ("content_types", content_types)):
        if v is not None:
            body[k] = v
    return body


def _volume_segment(name_or_id: str) -> str:
    v = str(name_or_id or "")
    if not _VOLUME_ID.match(v) and not _VOLUME_NAME.match(v):
        raise _bad(f"invalid volume name or id {v!r}: volume names are 1-63 letters, numbers, "
                   "dots, dashes or underscores, starting with a letter or number", "volume")
    return quote(v, safe="")


def _ref_segment(ref: str, label: str = "ref") -> str:
    r = str(ref or "")
    if not _REF.match(r):
        raise _bad(f"invalid {label} {r!r}", label)
    return quote(r, safe="")


def _abs_path(p: str, label: str = "path") -> str:
    s = str(p or "")
    if not s.startswith("/") or "\0" in s:
        raise _bad(f"{label} must be an absolute path, got {s!r}", label)
    return s


#: The ``{mount}`` segment of an attach, which carries ``mount_path`` in the body instead.
_ATTACH_SEGMENT = "_"
# How long attach keeps retrying a refused (429/503) or dropped request.
_ATTACH_RETRY_BUDGET_S = 90.0


def _mount_segment(path_or_id: str) -> str:
    """A mount's address in a sandbox route: its ``vm_…`` id, or its mount path
    (percent-encoded, which scoped API keys are refused; prefer the id)."""
    s = str(path_or_id or "")
    if s.startswith("vm_"):
        return _resource_id_segment(s, "mount id")
    return quote(_abs_path(s, "mount path"), safe="")


def _octal(mode: Optional[int]) -> Optional[str]:
    return None if mode is None else "0" + format(mode & 0o7777, "o")


def _flag(v: bool) -> Optional[str]:
    return "true" if v else None


def _range_header(offset: Optional[int], length: Optional[int]) -> Optional[Dict[str, str]]:
    if offset is None and length is None:
        return None
    o = offset or 0
    if o < 0 or (length is not None and length < 1):
        raise _bad("range needs offset >= 0 and a positive length", "range")
    end = str(o + length - 1) if length is not None else ""
    return {"range": f"bytes={o}-{end}"}


def _join(d: str, name: str) -> str:
    return f"/{name}" if d == "/" else f"{d.rstrip('/')}/{name}"


def _write_body(data: Any) -> _Buf:
    """What ``files.write`` accepts: ``str`` (sent as UTF-8) or bytes-like, the
    latter kept without a copy (see ``_as_buf``). Anything else is a TypeError,
    so ``write(p, 5)`` never lands five NUL bytes."""
    if isinstance(data, str):
        return data.encode()
    if isinstance(data, (bytes, bytearray, memoryview)):
        return _as_buf(data)
    raise TypeError(f"files.write: data must be str, bytes, bytearray or memoryview, got {type(data).__name__}")


def _saw_head(vol: "_VolumeBase", r: Any) -> Dict[str, Any]:
    """Keep ``head_commit_id`` current after a call that moved the head."""
    out = dict(r)
    if out.get("head_commit_id"):
        vol._data["head_commit_id"] = out["head_commit_id"]
    return out


def _file_page(r: Any) -> Dict[str, Any]:
    return {"entries": list(r.get("entries") or []), "next_cursor": r.get("next_cursor"),
            "commit_id": r.get("commit_id")}


def _files_query(path: str, recursive: bool, at: Optional[str], limit: Optional[int],
                 cursor: Optional[str]) -> Dict[str, Any]:
    return {"path": _abs_path(path), "recursive": _flag(recursive), "at": at, "limit": limit, "cursor": cursor}


# ───────────────────────── mount specs ─────────────────────────


@dataclass(frozen=True)
class VolumeMountSpec:
    """How to mount a volume: which one, which subdirectory, read-only or not.
    Immutable — :meth:`subdir` and :meth:`read_only` return new specs."""

    volume: str
    subdir_path: str = ""
    is_read_only: bool = False
    #: ``None`` = the server default (``"private"``).
    share_mode: Optional[str] = None
    #: ``None`` = the server default (see :meth:`share`).
    share_fallback: Optional[str] = None
    #: ``False``: the mount never fails its create or attach (see :meth:`optional`).
    is_required: bool = True

    def subdir(self, path: str) -> "VolumeMountSpec":
        """Mount only this subdirectory (created on mount if missing)."""
        return VolumeMountSpec(self.volume, _abs_path(path, "subdir"), self.is_read_only, self.share_mode, self.share_fallback, self.is_required)

    def read_only(self) -> "VolumeMountSpec":
        """Mount read-only. Writes fail with EROFS; ``pull()`` still works."""
        return VolumeMountSpec(self.volume, self.subdir_path, True, self.share_mode, self.share_fallback, self.is_required)

    def share(self, mode: str, fallback: Optional[str] = None) -> "VolumeMountSpec":
        """Name a share mode: ``"node"`` or ``"private"``. Accepted for
        compatibility and ignored, as is ``fallback`` (``"refuse"`` or
        ``"private"``): a Disk mount is always private (its own copy)
        and counts toward ``max_mounts_per_sandbox``, ``"node"`` included; a
        Drive mount is always shared (see the mount's
        ``share_effective``)."""
        fb = self.share_fallback if fallback is None else _share_fallback(fallback)
        return VolumeMountSpec(self.volume, self.subdir_path, self.is_read_only, _share_mode(mode), fb, self.is_required)

    def optional(self) -> "VolumeMountSpec":
        """Never fail the create (or attach) for this mount (``required:
        false``). When it cannot be mounted, the sandbox boots without it and
        the mount is held: ``state`` ``"pending"`` (retried with backoff) or
        ``"failed"`` (retried when the volume's head changes), with ``code``
        and ``error``. Nothing is at the mount path until it is mounted."""
        return VolumeMountSpec(self.volume, self.subdir_path, self.is_read_only, self.share_mode, self.share_fallback, False)

    def to_json(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"volume": self.volume, "read_only": self.is_read_only, "subdir": self.subdir_path}
        if self.share_mode:
            out["share"] = self.share_mode
        if self.share_fallback:
            out["share_fallback"] = self.share_fallback
        if not self.is_required:
            out["required"] = False
        return out


def _share_mode(mode: Any) -> str:
    if mode not in ("node", "private"):
        raise _bad('share must be "node" or "private"', "share")
    return str(mode)


def _share_fallback(mode: Any) -> str:
    if mode not in ("refuse", "private"):
        raise _bad('share_fallback must be "refuse" or "private"', "share_fallback")
    return str(mode)


def _to_mount_spec(v: Any) -> VolumeMountSpec:
    if isinstance(v, VolumeMountSpec):
        return v
    if isinstance(v, _VolumeBase):
        return VolumeMountSpec(v.id)
    if isinstance(v, str):
        _volume_segment(v)
        return VolumeMountSpec(v)
    raise _bad("a volume mount is a Volume, a vol.subdir()/read_only() spec, or a volume name", "volumes")


def _attach_body(path: str, volume: Any, share: Optional[str] = None, share_fallback: Optional[str] = None,
                 required: Optional[bool] = None) -> Dict[str, Any]:
    spec = _to_mount_spec(volume)
    if share is not None:
        spec = spec.share(share, share_fallback)
    elif share_fallback is not None:
        spec = VolumeMountSpec(spec.volume, spec.subdir_path, spec.is_read_only, spec.share_mode, _share_fallback(share_fallback), spec.is_required)
    if required is False:
        spec = spec.optional()
    body = spec.to_json()
    body["mount_path"] = _abs_path(path, "mount path")
    return body


def serialize_volume_mounts(volumes: Any) -> Any:
    """The ``volumes`` field of a sandbox create: ``{"/data": {volume, read_only,
    subdir}}``. A legacy list is passed through untouched."""
    if isinstance(volumes, list):
        return volumes
    return {_abs_path(p, "mount path"): _to_mount_spec(v).to_json() for p, v in volumes.items()}


# ───────────────────────── upload planning (shared) ─────────────────────────


@dataclass
class _Planned:
    path: str
    size: int
    mode: int
    mtime: int
    local: Optional[str] = None
    data: Optional[_Buf] = None
    # Found by a tree walk, which never follows a symlink: opened with
    # O_NOFOLLOW so one swapped in after the walk is refused, not read.
    nofollow: bool = False


class VolumeUploader:
    """Collects what one ``files.upload()`` sends. Local files are read only
    when hashed and when the server asks for a block it does not have."""

    def __init__(self) -> None:
        self._files: List[_Planned] = []
        self._dirs: List[str] = []
        self._removes: List[str] = []
        self._base_id: Optional[str] = None

    def file(self, src: Union[str, "os.PathLike[str]", bytes, bytearray, memoryview], dst: str, *,
             mode: Optional[int] = None, mtime: Optional[int] = None) -> "VolumeUploader":
        """Upload one file to ``dst``. ``src`` is a local path, or the bytes themselves."""
        path = _abs_path(dst, "dst")
        now = int(time.time() * 1000)
        if isinstance(src, (bytes, bytearray, memoryview)):
            data = _as_buf(src)
            self._files.append(_Planned(path, len(data), 0o644 if mode is None else mode,
                                        now if mtime is None else mtime, data=data))
            return self
        local = os.fspath(src)
        st = os.stat(local)
        if not _stat.S_ISREG(st.st_mode):
            raise _bad(f"{local} is not a regular file", "src")
        self._files.append(_Planned(path, st.st_size, (st.st_mode & 0o7777) if mode is None else mode,
                                    int(st.st_mtime * 1000) if mtime is None else mtime, local=local))
        return self

    def dir(self, local_dir: Union[str, "os.PathLike[str]"], dst: str) -> "VolumeUploader":
        """Upload a local directory tree to ``dst``. Empty directories are kept;
        symlinks and special files are skipped."""
        root = _abs_path(dst, "dst")

        def walk(local: str, remote: str) -> None:
            with os.scandir(local) as it:
                ents = sorted(it, key=lambda e: e.name)
            if not ents:
                self._dirs.append(remote)
            for e in ents:
                rp = _join(remote, e.name)
                if e.is_dir(follow_symlinks=False):
                    walk(e.path, rp)
                elif e.is_file(follow_symlinks=False):
                    st = e.stat(follow_symlinks=False)
                    self._files.append(_Planned(rp, st.st_size, st.st_mode & 0o7777,
                                                int(st.st_mtime * 1000), local=e.path, nofollow=True))

        walk(os.fspath(local_dir), root)
        return self

    def mkdir(self, dst: str) -> "VolumeUploader":
        """Create an empty directory (and its parents) at ``dst``."""
        self._dirs.append(_abs_path(dst, "dst"))
        return self

    def remove(self, path: str) -> "VolumeUploader":
        """Remove ``path`` in the same commit as this upload's files and folders.
        Removes run first, so removing ``/a`` and writing ``/b`` is a rename; a
        folder is removed with its contents. A path the volume does not hold
        refuses the whole commit (409 ``path_not_found``) and nothing changes.
        The removes go with the first 10,000 files: an upload that fits one
        plan is one commit."""
        self._removes.append(_abs_path(path, "path"))
        return self


def _open_local(f: _Planned) -> BinaryIO:
    assert f.local is not None
    if not f.nofollow:
        return open(f.local, "rb")
    fd = os.open(f.local, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    return os.fdopen(fd, "rb")


def _read_slice(f: _Planned, offset: int, length: int) -> bytes:
    if f.data is not None:
        return bytes(f.data[offset:offset + length])
    assert f.local is not None
    with _open_local(f) as fh:
        fh.seek(offset)
        b: bytes = fh.read(length)
    if len(b) != length:
        raise PlatinumError(0, {"path": f.local}, f"{f.local} changed size during upload", "bad_request")
    return b


def _hash_blocks(f: _Planned) -> List[str]:
    """sha256 of every 1 MiB chunk, streaming (a 5 GiB file never sits in memory)."""
    out: List[str] = []
    if f.data is not None:
        for off in range(0, f.size, VOLUME_BLOCK_SIZE):
            out.append(hashlib.sha256(f.data[off:off + VOLUME_BLOCK_SIZE]).hexdigest())
        return out
    assert f.local is not None
    with _open_local(f) as fh:
        for off in range(0, f.size, VOLUME_BLOCK_SIZE):
            want = min(VOLUME_BLOCK_SIZE, f.size - off)
            b = fh.read(want)
            if len(b) != want:
                raise PlatinumError(0, {"path": f.local}, f"{f.local} changed size during upload", "bad_request")
            out.append(hashlib.sha256(b).hexdigest())
    return out


def _batches(files: List[_Planned]) -> List[List[_Planned]]:
    seen = set()
    for f in files:
        if f.path in seen:
            raise _bad(f"{f.path} appears twice in one upload", "dst")
        seen.add(f.path)
    out: List[List[_Planned]] = []
    cur: List[_Planned] = []
    blocks = 0
    for f in files:
        n = -(-f.size // VOLUME_BLOCK_SIZE)
        if cur and (len(cur) >= _PLAN_MAX_FILES or blocks + n > _PLAN_MAX_BLOCKS):
            out.append(cur)
            cur, blocks = [], 0
        cur.append(f)
        blocks += n
    if cur or not out:
        out.append(cur)
    return out


_Where = Dict[str, Tuple[_Planned, int, int]]


def _plan_body(batch: List[_Planned], hashes: List[List[str]], dirs: List[str],
               overwrite: bool, removes: Optional[List[str]] = None) -> Tuple[Dict[str, Any], _Where]:
    where: _Where = {}
    files = []
    for f, shas in zip(batch, hashes):
        for i, sha in enumerate(shas):
            if sha not in where:
                off = i * VOLUME_BLOCK_SIZE
                where[sha] = (f, off, min(VOLUME_BLOCK_SIZE, f.size - off))
        files.append({"path": f.path, "size": f.size, "mode": f.mode, "mtime": f.mtime, "blocks": shas})
    body: Dict[str, Any] = {"overwrite": overwrite, "files": files, "dirs": dirs}
    if removes:
        body["removes"] = removes
    return body, where


def _confirm_removes(body: Dict[str, Any], plan: Dict[str, Any]) -> None:
    """An API that predates removes plans the files alone and does not count
    the removes it took: refuse it, so the plan is cancelled, never committed."""
    n = len(body.get("removes") or [])
    if n and plan.get("removes") != n:
        raise ConflictError(409, {"code": "removes_unsupported", "removes": n},
                            "this API does not take removes in an upload; nothing was planned or changed",
                            "removes_unsupported")


def _upload_batches(up: "VolumeUploader") -> List[List[_Planned]]:
    """The upload's plans. base_id needs one: a second plan would be built
    on the first one's commit, not on base_id."""
    out = _batches(up._files)
    b = up._base_id
    if b is not None:
        if not isinstance(b, str) or not b:
            raise _bad("base_id must be a commit id", "base_id")
        if len(out) > 1:
            raise _bad(f"base_id needs an upload that is one commit: at most {_PLAN_MAX_FILES} files", "base_id")
    return out


def _with_base_id(up: "VolumeUploader", body: Dict[str, Any]) -> Dict[str, Any]:
    if up._base_id is not None:
        body["base_id"] = up._base_id
    return body


def _confirm_base_id(body: Dict[str, Any], plan: Dict[str, Any]) -> None:
    """An API that does not echo base_id did not check it, and its commit could
    merge with another write: refuse it, so the plan is cancelled, never
    committed."""
    b = body.get("base_id")
    if b is not None and plan.get("base_id") != b:
        raise ConflictError(409, {"code": "base_id_unsupported", "base_id": b},
                            "this API does not check base_id on an upload; nothing was planned or changed",
                            "base_id_unsupported")


def _missing_from(e: PlatinumError) -> List[str]:
    if isinstance(e, ValidationError) and isinstance(e.body, dict):
        m = e.body.get("missing")
        if isinstance(m, list):
            return [str(x) for x in m]
    return []


def _upload_result(commits: List[Dict[str, Any]], files: int, blocks: int, nbytes: int) -> Dict[str, Any]:
    out = dict(commits[-1])
    out.update({"files": files, "uploaded_blocks": blocks, "uploaded_bytes": nbytes, "commits": commits})
    return out


def _commit_backoff(e: CommitFailedError, attempt: int) -> float:
    hinted = float(e.retry_after_seconds) if e.retry_after_seconds is not None else 0.0
    return max(hinted, 0.5 * float(2 ** attempt))


# ── upload pacing and retries ──


def _refused(e: BaseException) -> bool:
    """The server refused the call without doing it (429, or a 503 with a code): safe to send again."""
    return isinstance(e, RateLimitError) or (
        isinstance(e, PlatinumError) and e.status == 503 and not isinstance(e, CommitFailedError))


def _transient(e: BaseException) -> bool:
    """A block PUT that may succeed if sent again: refused, timed out, cut off, or a 5xx."""
    if isinstance(e, (PlatinumTimeoutError, PlatinumConnectionError)):
        return True
    return _refused(e) or (isinstance(e, PlatinumError) and e.status in (500, 502, 503, 504, 520, 521, 522, 523, 524))


def _retry_wait(e: BaseException, attempt: int) -> float:
    """The server's Retry-After (header or body), else exponential backoff with jitter."""
    hinted = getattr(e, "retry_after_seconds", None)
    body = getattr(e, "body", None)
    if hinted is None and isinstance(body, dict):
        hinted = body.get("retryAfterSeconds", body.get("retry_after"))
    try:
        h = float(hinted) if hinted is not None else 0.0
    except (TypeError, ValueError):
        h = 0.0
    if h > 0:
        return min(_RETRY_WAIT_CAP_S, h)
    return min(_RETRY_WAIT_CAP_S, 0.5 * float(2 ** attempt)) * (0.5 + random.random() / 2)


def _plan_lost(e: BaseException) -> bool:
    """The gateway lost the upload plan (it restarted, or the plan lapsed)."""
    return isinstance(e, NotFoundError) and getattr(e, "code", None) == "not_found"


def _plan_released(e: BaseException) -> bool:
    """The server already dropped the plan (its commit was refused for good)."""
    body = getattr(e, "body", None)
    return isinstance(body, dict) and body.get("upload_released") is True


class _Pacer:
    """How many blocks go at once and how long each may take. The link's
    speed is measured as blocks land: a slow uplink runs fewer blocks at once
    (each should take about _TARGET_BLOCK_S), and a block's timeout follows
    from how long it should take. A timeout halves the width."""

    def __init__(self, most: int):
        self.most = max(1, most)
        self.cap = min(self.most, _SLOW_START_BLOCKS)
        self.in_flight = 0
        self.bytes = 0
        self.t0 = time.monotonic()

    def _rate(self) -> float:
        return self.bytes / max(1e-3, time.monotonic() - self.t0) if self.bytes else 0.0

    def width(self) -> int:
        r = self._rate()
        by_speed = int(r * _TARGET_BLOCK_S / VOLUME_BLOCK_SIZE) if r > 0 else self.cap
        return max(1, min(self.most, self.cap, max(1, by_speed)))

    def timeout(self, n: int) -> float:
        r = self._rate()
        expect = self.width() * n / r if r > 0 else 0.0
        return min(_BLOCK_TIMEOUT_MAX_S, max(_BLOCK_TIMEOUT_MIN_S, 4 * expect))

    def landed(self, n: int) -> None:
        self.bytes += n
        if self.cap < self.most:
            self.cap += 1

    def stalled(self) -> None:
        self.cap = max(1, self.cap // 2)


class _SyncPacer(_Pacer):
    def __init__(self, most: int):
        super().__init__(most)
        self.cv = threading.Condition()

    def acquire(self) -> None:
        with self.cv:
            while self.in_flight >= self.width():
                self.cv.wait(1.0)
            self.in_flight += 1

    def release(self) -> None:
        with self.cv:
            self.in_flight -= 1
            self.cv.notify_all()


class _AsyncPacer(_Pacer):
    def __init__(self, most: int):
        super().__init__(most)
        self.cv = asyncio.Condition()

    async def acquire(self) -> None:
        async with self.cv:
            while self.in_flight >= self.width():
                try:
                    await asyncio.wait_for(self.cv.wait(), 1.0)
                except asyncio.TimeoutError:
                    pass
            self.in_flight += 1

    async def release(self) -> None:
        async with self.cv:
            self.in_flight -= 1
            self.cv.notify_all()


class VolumePage:
    """One page of ``volumes.list()``."""

    def __init__(self, volumes: List[Any], next_cursor: Optional[str]):
        self.volumes = volumes
        self.next_cursor = next_cursor

    def __iter__(self) -> Iterator[Any]:
        return iter(self.volumes)

    def __len__(self) -> int:
        return len(self.volumes)


class _VolumeBase:
    """State shared by the sync and async volume handles."""

    def __init__(self, client: Any, data: Dict[str, Any]):
        self._c = client
        self._data = data

    @property
    def id(self) -> str:
        return str(self._data["id"])

    @property
    def name(self) -> str:
        return str(self._data.get("name", ""))

    @property
    def temporary(self) -> bool:
        return bool(self._data.get("temporary"))

    @property
    def head_commit_id(self) -> Optional[str]:
        return self._data.get("head_commit_id")

    @property
    def size_limit_bytes(self) -> Optional[int]:
        return self._data.get("size_limit_bytes")

    @property
    def logical_bytes(self) -> Optional[int]:
        return self._data.get("logical_bytes")

    @property
    def sync_mode(self) -> str:
        """How a Disk syncs; not its type. ``"drive"``: on its own, keeping both versions on a conflict
        (every new volume). ``"git"``: an older volume that changes only on commit and pull, until it is converted."""
        return self._data.get("sync_mode") or "git"

    @property
    def type(self) -> str:
        """``"sharedfs"`` (a Drive) or ``"block"`` (a Disk), fixed at create (an older control plane names none: block)."""
        return self._data.get("type") or "block"

    @property
    def retention(self) -> Optional[Dict[str, Any]]:
        """The Disk's own history retention: ``{"mode": "never_expire"}`` (optionally with
        ``max_stored_bytes``) or ``{"mode": "window", "days": D, "keep_last": K}``. ``None``: the
        default policy (also from an older control plane, which names none)."""
        return self._data.get("retention")

    @property
    def file_count(self) -> Optional[int]:
        return self._data.get("file_count")

    @property
    def live_mounts(self) -> Optional[int]:
        return self._data.get("live_mounts")

    @property
    def data(self) -> Dict[str, Any]:
        """The last wire object this handle saw."""
        return dict(self._data)

    @property
    def _base(self) -> str:
        return f"/v1/volumes/{_volume_segment(self.id)}"

    def subdir(self, path: str) -> VolumeMountSpec:
        """Mount only this subdirectory."""
        return VolumeMountSpec(self.id).subdir(path)

    def read_only(self) -> VolumeMountSpec:
        """Mount read-only."""
        return VolumeMountSpec(self.id).read_only()

    def share(self, mode: str, fallback: Optional[str] = None) -> VolumeMountSpec:
        """Ask for a share mode (preview; see :meth:`VolumeMountSpec.share`)."""
        return VolumeMountSpec(self.id).share(mode, fallback)

    def optional(self) -> VolumeMountSpec:
        """A mount of this volume that never fails its create or attach (see :meth:`VolumeMountSpec.optional`)."""
        return VolumeMountSpec(self.id).optional()

    def __repr__(self) -> str:
        return f"{type(self).__name__}(id={self.id!r}, name={self.name!r})"


# ───────────────────────── sync ─────────────────────────


def _redact_body(commits: List[str], reason: str, dry_run: bool, confirm_data_loss: bool) -> Dict[str, Any]:
    body: Dict[str, Any] = {"commits": list(commits), "reason": reason}
    if dry_run:
        body["dry_run"] = True
    if confirm_data_loss:
        body["confirm_data_loss"] = True
    return body


def _convert_body(to: str, dry_run: bool) -> Dict[str, Any]:
    # `to` is not checked here: the API owns its names and answers 400 naming them.
    body: Dict[str, Any] = {"to": to}
    if dry_run:
        body["dry_run"] = True
    return body


class Volume(_VolumeBase):
    """A volume handle. Calls address it by id, so a rename never breaks it."""

    def __init__(self, client: Any, data: Dict[str, Any]):
        super().__init__(client, data)
        self.files = _VolumeFiles(self)
        self._hb_stop: Optional[threading.Event] = None

    def refresh(self) -> "Volume":
        self._data = self._c.request("GET", self._base)
        return self

    def rename(self, new_name: str) -> "Volume":
        _volume_segment(new_name)
        self._data = self._c.request("PATCH", self._base, json={"name": new_name})
        return self

    def delete(self, *, missing_ok: bool = False) -> None:
        """Delete the volume. Raises :class:`VolumeBusyError` while it is mounted."""
        self._c.request("DELETE", self._base, query={"missing_ok": _flag(missing_ok)})
        # Only once it is gone: a temporary volume whose delete was refused
        # (VolumeBusyError while mounted) stays alive only while it heartbeats.
        self._stop_heartbeat()

    def history(self, *, limit: Optional[int] = None, before: Optional[str] = None,
                include_side: bool = False) -> Dict[str, Any]:
        """Commits, newest first: ``{"commits": [...], "next_cursor": ...}``."""
        return dict(self._c.request("GET", f"{self._base}/commits",
                                    query={"limit": limit, "before": before, "include_side": _flag(include_side)}))

    def diff_page(self, *, from_: Optional[str] = None, to: Optional[str] = None, path: Optional[str] = None,
                  limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """One page of the file-level changes between two commits (compared from their
        indexes): ``{"from_commit_id", "to_commit_id", "changes": [...], "next_cursor"}``.
        ``from_`` defaults to the parent of ``to``; ``to`` to ``head``."""
        return dict(self._c.request("GET", f"{self._base}/diff", query={
            "from": from_, "to": to, "path": None if path is None else _abs_path(path),
            "limit": limit, "cursor": cursor}))

    def diff(self, *, from_: Optional[str] = None, to: Optional[str] = None,
             path: Optional[str] = None) -> List[Dict[str, Any]]:
        """Every change between two commits (all pages), sorted by path. Each is
        ``{"status": added|modified|deleted|renamed, "path", "old_path", "type", "before", "after"}``."""
        out: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        while True:
            page = self.diff_page(from_=from_, to=to, path=path, cursor=cursor)
            out.extend(page.get("changes") or [])
            cursor = page.get("next_cursor")
            if not cursor:
                return out

    def get_commit(self, ref: str) -> Dict[str, Any]:
        """One commit by id, tag, or ``head``, with its overwritten list."""
        return dict(self._c.request("GET", f"{self._base}/commits/{_ref_segment(ref)}"))

    def tag(self, name: str, commit: Optional[str] = None) -> Dict[str, Any]:
        """Point ``name`` at ``commit`` (default head). Moves an existing tag."""
        return dict(self._c.request("PUT", f"{self._base}/tags/{_ref_segment(name, 'tag')}",
                                    json={"commit": commit} if commit else {}))

    def untag(self, name: str) -> None:
        self._c.request("DELETE", f"{self._base}/tags/{_ref_segment(name, 'tag')}")

    def tags(self) -> List[Dict[str, Any]]:
        return list(self._c.request("GET", f"{self._base}/tags").get("tags") or [])

    def restore(self, ref: str) -> Dict[str, Any]:
        """Make ``ref`` the head again, as a new ``restore`` commit. The replaced
        head stays in history."""
        c = self._c.request("POST", f"{self._base}/restore", json={"to": ref})
        self._data["head_commit_id"] = c.get("id", self.head_commit_id)
        return dict(c)

    def convert(self, to: str, *, dry_run: bool = False) -> Dict[str, Any]:
        """Convert this volume between a Disk and a Drive, live and in place: the
        same id, name, size and mount paths; running sandboxes are switched
        without a restart. ``"shared"`` makes a Disk a Drive;
        ``"block"`` makes a Drive a Disk. Returns
        the run (``state == "running"``): read it with ``conversion()``.
        ``dry_run=True`` runs the checks and starts nothing. Refusals raise with
        their code: 409 ``already_shared``, ``already_block``, ``not_drive_mode``
        (an older Disk whose sync the platform has not updated yet: detach all mounts and wait), ``temporary_volume``,
        ``own_retention`` (set ``retention=None`` first), ``root_disk``,
        ``exclusive_mount``, ``guest_cannot_share``, ``host_cannot_share``,
        ``too_large``, ``block_head_gone``, ``convert_in_progress``; 503
        ``sharedfs_unavailable``, ``volume_not_ready``."""
        return dict(self._c.request("POST", f"{self._base}/convert", json=_convert_body(to, dry_run)))

    def conversion(self) -> Dict[str, Any]:
        """The latest conversion of this volume (``state == "none"`` when never
        asked), with the volume's ``type`` now."""
        r = dict(self._c.request("GET", f"{self._base}/convert"))
        if r.get("type"):
            self._data["type"] = r["type"]
        return r

    def redact(self, commits: List[str], *, reason: str, dry_run: bool = False,
               confirm_data_loss: bool = False) -> Dict[str, Any]:
        """Remove the content the versions ``commits`` added or changed, for good.
        Every other version reads as before. ``dry_run=True`` returns the plan and
        changes nothing; otherwise ``confirm_data_loss=True`` is required. Refusals
        raise with their code: 409 ``content_still_live`` (a kept version serves the
        content), ``content_in_fork``, ``redaction_blocked``, ``redaction_in_progress``,
        ``volume_changed``, 410 ``version_redacted``, 422 ``not_redactable``,
        ``nothing_to_redact`` (a named version changed only content its base already
        serves: add its ``added_by`` to ``commits``), ``redaction_too_large``. A
        redaction still running after 10 minutes comes back with
        ``state == "running"``: poll ``redaction(id)``."""
        return dict(self._c.request("POST", f"{self._base}/redactions", json=_redact_body(commits, reason, dry_run, confirm_data_loss)))

    def redaction(self, redaction_id: str) -> Dict[str, Any]:
        """A redaction of this volume by id."""
        return dict(self._c.request("GET", f"{self._base}/redactions/{quote(redaction_id, safe='')}"))

    def fork(self, name: str, *, at: Optional[str] = None) -> "Volume":
        """A new volume starting at ``at`` (default head). Zero bytes are copied."""
        _volume_segment(name)
        body: Dict[str, Any] = {"name": name}
        if at:
            body["at"] = at
        return Volume(self._c, self._c.request("POST", f"{self._base}/fork", json=body))

    def mounts(self) -> List[Dict[str, Any]]:
        """Live mounts of this volume across every sandbox."""
        return list(self._c.request("GET", f"{self._base}/mounts").get("mounts") or [])

    def health(self, *, probe: bool = True) -> Dict[str, Any]:
        """Why the volume is stuck, if it is: ``status`` (ok, degraded, stuck),
        ``reason`` and ``reasons``, with its gateway lock, open uploads, merge
        queue, mounts and unflushed blocks. Read-only. ``probe=False`` skips
        asking the volume's gateway host."""
        return dict(self._c.request("GET", f"{self._base}/health", query=None if probe else {"probe": "false"}))

    # ── publish and wait (handoffs between sandboxes) ──
    def commit(self, *, mount_id: Optional[str] = None, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Commit every read/write mount of this volume in a running sandbox (or
        only ``mount_id``) and wait for the merges. ``commit_id`` in the answer is
        the head that holds them all: a reader passes it to :meth:`wait_for`. A
        commit still running is polled until it lands, for up to ``timeout``
        seconds (default 15 min) in all; past that a :class:`PlatinumTimeoutError`
        names its ``command_ids``, and the commits carry on. ``commit_failed`` is
        retried a few times first."""
        path = f"{self._base}/commit"
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        def attempt() -> Any:
            command_ids: Optional[List[str]] = None
            while True:
                body, headers = _publish_poll(deadline, command_ids, mount_id, path)
                r = self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_PUBLISH_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_ids = out.get("command_ids") or command_ids

        r = dict(_sync_commit_retry(attempt))
        if r.get("head_commit_id"):
            self._data["head_commit_id"] = r["head_commit_id"]
        return dict(r)

    def wait_for(self, commit_id: str, *, mount_id: Optional[str] = None, timeout: float = 60.0) -> Dict[str, Any]:
        """Wait until ``mount_id`` (default: every mount in a running sandbox) shows
        a head that holds ``commit_id``. Raises :class:`PlatinumTimeoutError` after
        ``timeout`` seconds."""
        path, end = _wait_path(self._base, mount_id), time.monotonic() + timeout
        while True:
            left = max(0.0, min(50.0, end - time.monotonic()))
            try:
                return dict(self._c._request_once("GET", path, query={"commit": commit_id, "timeout": f"{left:.1f}"}, timeout=left + 15))
            except PlatinumError as e:
                if e.status != 408:
                    raise
                if time.monotonic() >= end:
                    raise PlatinumTimeoutError(e.body, f"{commit_id} was not applied within {timeout:g} s", "wait_timeout") from None

    # ── temporary volumes ──
    def _start_heartbeat(self) -> None:
        stop = threading.Event()
        self._hb_stop = stop
        route = f"{self._base}/heartbeat"

        def beat() -> None:
            while not stop.wait(_TEMP_HEARTBEAT_S):
                try:
                    self._c.request("POST", route)
                except Exception:
                    pass

        threading.Thread(target=beat, name=f"pt-volume-heartbeat-{self.id}", daemon=True).start()

    def _stop_heartbeat(self) -> None:
        if self._hb_stop is not None:
            self._hb_stop.set()
            self._hb_stop = None

    def close(self) -> None:
        """Delete a temporary volume and stop heartbeating. Also run by ``with``.

        A temporary volume that is still mounted is refused with
        :class:`VolumeBusyError` and keeps heartbeating: detach it, then close again."""
        if self.temporary:
            self.delete(missing_ok=True)
        self._stop_heartbeat()

    def __enter__(self) -> "Volume":
        return self

    def __exit__(self, *a: object) -> None:
        # Out of scope nothing can close it again: stop beating even when the
        # close is refused (a mounted volume stays alive through its mount).
        try:
            self.close()
        finally:
            self._stop_heartbeat()


class _VolumeUpload(VolumeUploader):
    """``with vol.files.upload(overwrite=True) as up:`` — sends on a clean exit;
    the answer is on ``up.result``."""

    def __init__(self, files: "_VolumeFiles", overwrite: bool, concurrency: int):
        super().__init__()
        self._vf = files
        self._overwrite = overwrite
        self._concurrency = concurrency
        self.result: Optional[Dict[str, Any]] = None

    def __enter__(self) -> "_VolumeUpload":
        return self

    def __exit__(self, exc_type: Any, *a: object) -> None:
        if exc_type is None:
            self.result = self._vf._run_upload(self, self._overwrite, self._concurrency)


class _VolumeFiles:
    """``vol.files`` — file calls that need no sandbox."""

    def __init__(self, vol: Volume):
        self._v = vol
        self._c = vol._c

    def list(self, path: str = "/", *, recursive: bool = False, at: Optional[str] = None,
             limit: Optional[int] = None) -> List[Dict[str, Any]]:
        """Entries under ``path`` (all pages): ``[{path, type, size, mtime}]``.
        Every page reads the commit the first page saw, so a write landing
        mid-listing never shows a file twice or drops one."""
        out: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        while True:
            r = self.list_page(path, recursive=recursive, at=at, limit=limit, cursor=cursor)
            out.extend(r["entries"])
            cursor = r["next_cursor"]
            if limit is not None and len(out) >= limit:
                return out[:limit]
            if not cursor:
                return out
            at = at or r["commit_id"]

    def list_page(self, path: str = "/", *, recursive: bool = False, at: Optional[str] = None,
                  limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """One page: ``{"entries", "next_cursor", "commit_id"}``. Pass
        ``at=commit_id`` with the cursor to keep reading the same version."""
        return _file_page(self._c.request("GET", f"{self._v._base}/files",
                                          query=_files_query(path, recursive, at, limit, cursor)))

    def stat(self, path: str, *, at: Optional[str] = None) -> Dict[str, Any]:
        return dict(self._c.request("GET", f"{self._v._base}/files/stat", query={"path": _abs_path(path), "at": at}))

    def usage(self, path: str = "/", *, at: Optional[str] = None) -> Dict[str, Any]:
        """A folder's size (its files' sizes summed, as a sub_path mount counts
        it) and whether a sub_path mount of it fits: ``bytes``, ``complete``,
        ``sub_path_max_bytes``, ``mountable``."""
        return dict(self._c.request("GET", f"{self._v._base}/files/usage", query={"path": _abs_path(path), "at": at}))

    def read(self, path: str, *, at: Optional[str] = None, offset: Optional[int] = None,
             length: Optional[int] = None, timeout: Optional[float] = None) -> bytes:
        """A file's bytes, or the window ``[offset, offset+length)``. Symlinks
        are never followed (``not_a_file``)."""
        return _read_whole(lambda: self._c._request_once(
            "GET", f"{self._v._base}/files/content", query={"path": _abs_path(path), "at": at},
            headers=_range_header(offset, length), raw_response=True, timeout=timeout), path)

    def read_text(self, path: str, *, at: Optional[str] = None, encoding: str = "utf-8") -> str:
        return self.read(path, at=at).decode(encoding)

    def read_stream(self, path: str, *, at: Optional[str] = None, offset: Optional[int] = None,
                    length: Optional[int] = None, chunk_size: int = VOLUME_BLOCK_SIZE,
                    timeout: Optional[float] = None) -> Iterator[bytes]:
        """A file's bytes as chunks, without holding the whole file in memory::

            with open("model.bin", "wb") as out:
                for chunk in vol.files.read_stream("/models/model.bin"):
                    out.write(chunk)
        """
        route = f"{self._v._base}/files/content"
        params = {k: v for k, v in {"path": _abs_path(path), "at": at}.items() if v}
        with self._c._http.stream("GET", self._c.api_url + route, params=params,
                                  headers=_range_header(offset, length), timeout=timeout) as r:
            if r.status_code >= 400:
                r.read()
                raise _error_from_response("GET", route, r.status_code, _body_of(r))
            yield from r.iter_bytes(chunk_size)

    def write(self, path: str, data: _Data, *, overwrite: bool = True, mode: Optional[int] = None,
              timeout: Optional[float] = None) -> Dict[str, Any]:
        """Write one file as one commit. Bodies over 8 MiB (``VOLUME_MAX_PUT_BYTES``)
        switch to the upload protocol on their own, which also skips blocks the
        volume already has and survives a slow or flaky link. A bytearray or
        memoryview is sent without being copied whole."""
        _abs_path(path)
        body = _write_body(data)
        if len(body) > VOLUME_MAX_PUT_BYTES:
            up = VolumeUploader().file(body, path, mode=mode)
            r = self._run_upload(up, overwrite, _BLOCK_PUT_CONCURRENCY)
            r.update({"path": path, "size": len(body)})
            return r
        return _saw_head(self._v, self._c.request(
            "PUT", f"{self._v._base}/files/content",
            query={"path": path, "overwrite": "true" if overwrite else "false", "mode": _octal(mode)},
            content=bytes(body), headers={"content-type": "application/octet-stream"},
            timeout=timeout if timeout is not None else _LONG_CALL_S))

    def upload(self, fill: Optional[Callable[[VolumeUploader], Any]] = None, *, overwrite: bool = False,
               concurrency: int = _BLOCK_PUT_CONCURRENCY, base_id: Optional[str] = None) -> Any:
        """Upload many files, one commit per 10,000, sending only the 1 MiB
        blocks the org does not already hold::

            with vol.files.upload(overwrite=True) as up:
                up.dir("./dataset", "/dataset")
                up.file("./model.bin", "/models/model.bin")
            print(up.result["uploaded_bytes"])

        or ``vol.files.upload(lambda up: up.dir("./d", "/d"))``, which returns
        the result. Without ``overwrite`` an existing path fails the batch with
        ``path_exists``.

        Each block is retried on its own (timeouts, dropped connections, 429
        and 5xx), and fewer go at once on a slow link. A plan refused because
        the org's upload slots are all taken waits for one (up to 10 minutes).
        If the upload fails or is interrupted (Ctrl-C), its plan is cancelled
        so it holds no slot and reserves no bytes.

        ``base_id`` (a commit id): the upload lands only with that commit as its
        parent, on the volume's head, never merged with another write. When the
        head is another commit it raises ``ConflictError`` with code
        ``head_moved`` and nothing changes: read the head and upload again. An
        API that does not check it raises ``base_id_unsupported`` and its plan
        is cancelled. It needs an upload that fits one plan (10,000 files)."""
        if fill is None:
            u = _VolumeUpload(self, overwrite, concurrency)
            u._base_id = base_id
            return u
        up = VolumeUploader()
        up._base_id = base_id
        fill(up)
        return self._run_upload(up, overwrite, concurrency)

    def _run_upload(self, up: VolumeUploader, overwrite: bool, concurrency: int) -> Dict[str, Any]:
        base = self._v._base
        commits: List[Dict[str, Any]] = []
        counts = [0, 0]
        lock = threading.Lock()
        pacer = _SyncPacer(concurrency)
        stop = threading.Event()
        pool = ThreadPoolExecutor(max_workers=max(1, concurrency))
        interrupted = False
        try:
            for i, batch in enumerate(_upload_batches(up)):
                hashes = list(pool.map(_hash_blocks, batch))
                body, where = _plan_body(batch, hashes, up._dirs if i == 0 else [], overwrite,
                                         up._removes if i == 0 else [])
                _with_base_id(up, body)

                def put(uid: str, sha: str) -> None:
                    if sha not in where:
                        raise PlatinumError(0, {"sha": sha}, f"server asked for block {sha} that is not in this upload",
                                            "bad_request")
                    f, off, n = where[sha]
                    route = f"{base}/files/upload/{uid}/blocks/{_resource_id_segment(sha, 'block sha')}"
                    attempt = 0
                    while True:
                        if stop.is_set():
                            raise PlatinumConnectionError(None, "upload stopped")
                        pacer.acquire()
                        try:
                            self._c._request_once("PUT", route, content=_read_slice(f, off, n),
                                            headers={"content-type": "application/octet-stream"},
                                            timeout=pacer.timeout(n))
                            with pacer.cv:
                                pacer.landed(n)
                        except PlatinumError as e:
                            attempt += 1
                            if stop.is_set() or not _transient(e) or attempt >= _UPLOAD_RETRIES:
                                raise
                            if isinstance(e, (PlatinumTimeoutError, PlatinumConnectionError)):
                                with pacer.cv:
                                    pacer.stalled()
                            wait = _retry_wait(e, attempt - 1)
                        else:
                            with lock:
                                counts[0] += 1
                                counts[1] += n
                            return
                        finally:
                            pacer.release()
                        stop.wait(wait)

                def put_all(uid: str, shas: List[str]) -> None:
                    futs = [pool.submit(put, uid, s) for s in sorted(set(shas))]
                    first: Optional[BaseException] = None
                    for fut in futs:
                        try:
                            fut.result()
                        except BaseException as e:  # noqa: BLE001 - re-raised below
                            if not isinstance(e, Exception):  # Ctrl-C: do not wait for the blocks in flight
                                stop.set()
                                raise
                            if first is None:
                                first = e
                                stop.set()  # no new block starts; the ones in flight finish
                    if first is not None:
                        raise first

                # A gateway restart loses the plan (404): plan again; stored blocks are not
                # resent. That goes on while each plan has less left to send than the one
                # before, and three times without that.
                stale, left = 0, -1
                while True:
                    plan = _sync_while_refused(lambda: self._c._request_once(
                        "POST", f"{base}/files/upload", json=body, timeout=_LONG_CALL_S), _PLAN_WAIT_BUDGET_S, 3)
                    uid = _resource_id_segment(plan["upload_id"], "upload id")
                    n_left = len(plan.get("missing") or [])
                    stale = 0 if left < 0 or n_left < left else stale + 1
                    left = n_left
                    try:
                        _confirm_removes(body, plan)
                        _confirm_base_id(body, plan)
                        put_all(uid, plan.get("missing") or [])
                        attempt = 0
                        while True:
                            try:
                                commits.append(self._commit_upload(f"{base}/files/upload/{uid}/commit",
                                                                   _with_base_id(up, {})))
                                break
                            except PlatinumError as e:
                                missing = _missing_from(e)
                                if not missing or attempt >= 2:
                                    raise
                                attempt += 1
                                put_all(uid, missing)
                        break
                    except BaseException as e:
                        interrupted = not isinstance(e, Exception)
                        # A failed or interrupted upload must not hold one of the
                        # org's upload slots, or its reserved bytes, until it lapses.
                        if not _plan_released(e):
                            self._cancel_plan(uid)
                        if interrupted or not _plan_lost(e) or stale >= 3:
                            raise
                        stop.clear()
        finally:
            stop.set()
            pool.shutdown(wait=not interrupted, cancel_futures=True)
        if commits and commits[-1].get("head_commit_id"):
            self._v._data["head_commit_id"] = commits[-1]["head_commit_id"]
        return _upload_result(commits, len(up._files), counts[0], counts[1])

    def uploads(self) -> List[Dict[str, Any]]:
        """Upload plans on this volume that have not committed, been cancelled or lapsed."""
        return list(self._c.request("GET", f"{self._v._base}/files/upload").get("uploads") or [])

    def cancel_upload(self, upload_id: str) -> None:
        """Cancel an upload plan: frees its slot and its reserved bytes. A no-op on one that already ended."""
        self._c.request("DELETE", f"{self._v._base}/files/upload/{_resource_id_segment(upload_id, 'upload id')}")

    def _cancel_plan(self, uid: str) -> None:
        try:
            self._c.request("DELETE", f"{self._v._base}/files/upload/{uid}", timeout=15.0)
        except Exception:
            pass

    def _commit_upload(self, route: str, body: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return dict(_sync_commit_retry(lambda: _sync_while_refused(
            lambda: self._c._request_once("POST", route, json=body or {}, timeout=_LONG_CALL_S),
            _RETRY_WAIT_CAP_S * _UPLOAD_RETRIES)))

    def copy(self, src: str, dst: str, *, recursive: bool = False, overwrite: bool = False) -> Dict[str, Any]:
        """Copy within this volume. Whole 1 MiB blocks are shared, not copied."""
        return _saw_head(self._v, self._c.request("POST", f"{self._v._base}/files/copy", json={
            "src": _abs_path(src, "src"), "dst": _abs_path(dst, "dst"), "recursive": recursive, "overwrite": overwrite}))

    def move(self, src: str, dst: str, *, overwrite: bool = False) -> Dict[str, Any]:
        return _saw_head(self._v, self._c.request("POST", f"{self._v._base}/files/move", json={
            "src": _abs_path(src, "src"), "dst": _abs_path(dst, "dst"), "overwrite": overwrite}))

    def remove(self, path: str, *, recursive: bool = False) -> Dict[str, Any]:
        return _saw_head(self._v, self._c.request("DELETE", f"{self._v._base}/files",
                                    query={"path": _abs_path(path), "recursive": _flag(recursive)}))


def _sync_while_refused(fn: Callable[[], Any], budget_s: float, dropped: int = 0) -> Any:
    """Retry a call the server refused (429/503), for up to budget_s in all, and up
    to ``dropped`` whose connection was refused or cut (the API restarting)."""
    until = time.monotonic() + budget_s
    attempt = 0
    while True:
        try:
            return fn()
        except PlatinumError as e:
            wait = _retry_wait(e, attempt)
            cut = isinstance(e, PlatinumConnectionError) and dropped > 0
            dropped -= int(cut)
            if (not _refused(e) and not cut) or time.monotonic() + wait > until:
                raise
            time.sleep(wait)
            attempt += 1


def _body_of(r: Any) -> Any:
    try:
        return r.json()
    except Exception:
        return r.text


def _commit_poll(deadline: float, command_id: Optional[str], path: str) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """The next commit request: its body and its ``Prefer`` header. A 202 is
    the commit still running, asked about again by its id; a retry after a
    ``commit_failed`` starts over without one (the server joins any commit
    still in flight on the mount, so a resend never doubles the work)."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise PlatinumTimeoutError(
            {"command_id": command_id},
            f"POST {path}: the commit is still running after the caller's timeout "
            f"(command {command_id}); it continues on the host")
    wait_s = max(1, min(_COMMIT_POLL_WAIT_S, int(left)))
    body: Dict[str, Any] = {"wait": True}
    if command_id:
        body["command_id"] = command_id
    return body, {"prefer": f"respond-async, wait={wait_s}"}


def _pull_poll(deadline: float, command_id: Optional[str], path: str) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """The next pull request: its body and its ``Prefer`` header. A 202 is the
    pull still running, asked about again by its id; a retry after a
    ``commit_failed`` starts over without one (the server joins a pull still
    running on the mount)."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise PlatinumTimeoutError(
            {"command_id": command_id},
            f"POST {path}: the pull is still running after the caller's timeout "
            f"(command {command_id}); it continues on the host")
    wait_s = max(1, min(_COMMIT_POLL_WAIT_S, int(left)))
    body: Dict[str, Any] = {"command_id": command_id} if command_id else {}
    return body, {"prefer": f"respond-async, wait={wait_s}"}


def _detach_late(command_id: Optional[str], path: str) -> PlatinumTimeoutError:
    return PlatinumTimeoutError(
        {"command_id": command_id},
        f"DELETE {path}: the detach is still running after the caller's timeout "
        f"(command {command_id or 'unknown'}); it continues on the host")


def _detach_left(deadline: float, command_id: Optional[str], path: str) -> float:
    """The timeout of a detach's next request: none goes out past the deadline,
    and none waits longer than it."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise _detach_late(command_id, path)
    return min(_LONG_CALL_S, left)


def _detach_pause(deadline: float) -> float:
    """The seconds until the next look at a mount whose detach still runs. The
    DELETE is not repeated meanwhile: an older API answers that one by ending
    the mount with its last writes still on their way."""
    return max(0.0, min(_DETACH_POLL_S, deadline - time.monotonic()))


def _detach_goes_on(e: PlatinumError) -> bool:
    """A detach's 503 that says the detach carries on by itself (its host is
    lost, or it ended half done). One without ``retryable`` is an error like
    any other."""
    return e.status == 503 and e.code == "unavailable" and isinstance(e.body, dict) and e.body.get("retryable") is True


def _detach_runs(first: Dict[str, Any], now: Dict[str, Any], command_id: Optional[str], path: str) -> bool:
    """Whether the detach of ``first`` (empty: not seen yet) still runs, by a look at the mount.
    Lost: its host does not answer, and may still hold the last writes; a DELETE
    then would end the mount without them, so it is waited for as well.
    A later start of the sandbox mounted it anew: that mount holds writes made
    after this call, so it is not the caller's to end, and this raises."""
    if first and now.get("generation") != first.get("generation"):
        raise ConflictError(
            409, {"mount": now, "command_id": command_id},
            f"DELETE {path}: the sandbox started again before the detach was over, and the volume "
            "is mounted in it; detach it again if it should go", "detach_interrupted")
    return now["state"] in ("unmounting", "lost")


def _mount_out(e: NotFoundError) -> None:
    """Only the mount is out. A sandbox that is gone says nothing about it: raised."""
    if e.code != "mount_not_found":
        raise e


def _detach_commit_id(commits: List[Dict[str, Any]], first: Dict[str, Any]) -> Optional[str]:
    """The commit a detach that outlived its request made: the mount's newest
    one, if it was made since the detach began (``started_at`` of its first
    202; when the API did not say: unless the mount already had it then)."""
    mount, since = first["mount"], first.get("started_at")
    c = next((x for x in commits if x["author"].get("mount_id") == mount["id"]), None)
    if c is None or (_when(c["created_at"]) < _when(since) if since else c["id"] == mount.get("last_commit_id")):
        return None
    return str(c["id"])


def _when(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


def _detach_answer(commit: Optional[Dict[str, Any]], last: Dict[str, Any]) -> Dict[str, Any]:
    """``commit``, and the ``note`` of the API's ``last`` answer when it had one."""
    return {"commit": commit, **({"note": last["note"]} if last.get("note") is not None else {})}


def _detach_commit(c: Dict[str, Any], commits: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Commit ``c`` as a detach answers it."""
    return {
        "commit_id": c["id"], "outcome": "fast" if c["on_head"] else "queued",
        "head_commit_id": next((x for x in commits if x["on_head"]), c)["id"],
        "overwritten": c.get("overwritten") or [], "skipped": c.get("skipped") or [],
        "overwritten_count": c["overwritten_count"], "duration_ms": (c.get("stats") or {}).get("duration_ms", 0),
    }


def _publish_poll(deadline: float, command_ids: Optional[List[str]], mount_id: Optional[str],
                  path: str) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """The next publish request: its body and its ``Prefer`` header. A 202 is a
    commit still running, asked about again by the ids it named."""
    left = deadline - time.monotonic()
    if left <= 0:
        raise PlatinumTimeoutError(
            {"command_ids": command_ids},
            f"POST {path}: a commit is still running after the caller's timeout "
            f"(commands {', '.join(command_ids or [])}); it continues on the host")
    wait_s = max(1, min(_COMMIT_POLL_WAIT_S, int(left)))
    body: Dict[str, Any] = {"command_ids": command_ids} if command_ids else ({"mount_id": mount_id} if mount_id else {})
    return body, {"prefer": f"respond-async, wait={wait_s}"}


def _sync_commit_retry(fn: Callable[[], Any]) -> Any:
    attempt = 0
    while True:
        try:
            return fn()
        except CommitFailedError as e:
            if not e.retryable or attempt >= _COMMIT_RETRIES:
                raise
            time.sleep(_commit_backoff(e, attempt))
            attempt += 1


class VolumeListing:
    """``pt.volumes.list()`` — iterate every volume, or take one ``page()``."""

    def __init__(self, fetch: Callable[[Optional[str]], VolumePage], before: Optional[str]):
        self._fetch = fetch
        self._before = before

    def page(self) -> VolumePage:
        return self._fetch(self._before)

    def __iter__(self) -> Iterator[Volume]:
        before = self._before
        while True:
            p = self._fetch(before)
            yield from p.volumes
            if not p.next_cursor or not p.volumes:
                return
            before = p.next_cursor



def _sync_body(sync_mode: Optional[str]) -> Dict[str, Any]:
    # Deprecated: the server accepts and ignores it (without a type it still asks for block).
    return {} if sync_mode is None else {"sync_mode": sync_mode}


def _retention_body(retention: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    # The server validates the shape and bounds (a bad one is a ValidationError).
    return {} if retention is None else {"retention": retention}


def _type_body(type: Optional[str], sync_mode: Optional[str]) -> Dict[str, Any]:
    return {**({} if type is None else {"type": type}), **_sync_body(sync_mode)}


def _create_body(name: str, type: Optional[str], sync_mode: Optional[str], retention: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {"name": name, **_type_body(type, sync_mode), **_retention_body(retention)}

class _Volumes:
    def __init__(self, client: Any):
        self._c = client

    def open(self, name: str, *, type: Optional[str] = None, sync_mode: Optional[str] = None, retention: Optional[Dict[str, Any]] = None) -> Volume:
        """The volume called ``name``, created if it does not exist.

        A new volume is a Drive (``"sharedfs"``) unless ``type`` is ``"block"`` (a Disk); with no ``type`` and no host
        serving Drives it is a Disk. ``type="sharedfs"`` where no host serves them is a 503
        ``sharedfs_unavailable``.

        An existing volume opens as it is: ``type`` is ignored, so a volume of the other type comes
        back without an error (check :attr:`Volume.type`).

        ``sync_mode`` is deprecated and ignored by the API (``"git"`` still asks for a Disk
        when no ``type`` is given).

        ``retention`` is the new volume's history retention (see :meth:`create`), for a Disk:
        with no ``type`` it makes the new volume a Disk, and with ``type="sharedfs"`` it is a
        400. An open never changes it: it compares the mode, a window's ``days`` and ``keep_last``, and
        ``max_stored_bytes`` only when you name it. Another setting is a 409 ``retention_mismatch``
        (change it with :meth:`set_retention`); an existing Drive is a 400."""
        if _VOLUME_ID.match(str(name or "")):
            return self.get(name)  # an id names an existing volume: missing is a 404, not a create
        return Volume(self._c, self._c.request("PUT", f"/v1/volumes/{_volume_segment(name)}", json={**_type_body(type, sync_mode), **_retention_body(retention)}))

    def create(self, name: str, *, type: Optional[str] = None, sync_mode: Optional[str] = None, retention: Optional[Dict[str, Any]] = None) -> Volume:
        """Create a volume: a Drive (``"sharedfs"``: one live file system every mount shares, no commits)
        unless ``type`` is ``"block"``, a Disk (a private copy per mount, shared by commits).
        ``sync_mode`` is deprecated and ignored (given without a ``type``, it still asks for a Disk).
        ``retention`` (a Disk's own history retention, see :meth:`set_retention`) asks for a
        Disk. Raises :class:`VolumeExistsError` when the name is taken."""
        _volume_segment(name)
        return Volume(self._c, self._c.request("POST", "/v1/volumes", json=_create_body(name, type, sync_mode, retention)))

    def set_sync_mode(self, name_or_id: str, sync_mode: str) -> Volume:
        """Deprecated: accepted and ignored; returns the volume unchanged."""
        return Volume(self._c, self._c.request("PATCH", f"/v1/volumes/{_volume_segment(name_or_id)}", json={"sync_mode": sync_mode}))

    def set_retention(self, name_or_id: str, retention: Optional[Dict[str, Any]]) -> Volume:
        """Change a Disk's history retention; ``None`` goes back to the default policy (the
        newest 50 commits and every commit of the last 7 days). ``{"mode": "never_expire"}`` keeps every
        commit (optional ``max_stored_bytes``); ``{"mode": "window", "days": D, "keep_last": K}`` keeps
        the newest ``K`` and every commit of the last ``D`` days. It applies at the next retention run
        (hourly): from ``never_expire`` to a window, that run expires the history outside it."""
        return Volume(self._c, self._c.request("PATCH", f"/v1/volumes/{_volume_segment(name_or_id)}", json={"retention": retention}))

    def get(self, name_or_id: str) -> Volume:
        return Volume(self._c, self._c.request("GET", f"/v1/volumes/{_volume_segment(name_or_id)}"))

    def list(self, *, limit: Optional[int] = None, before: Optional[str] = None,
             include_temporary: bool = False) -> VolumeListing:
        def fetch(cursor: Optional[str]) -> VolumePage:
            r = self._c.request("GET", "/v1/volumes", query={
                "limit": limit, "before": cursor, "include_temporary": _flag(include_temporary)})
            return VolumePage([Volume(self._c, d) for d in r.get("volumes") or []], r.get("next_cursor"))
        return VolumeListing(fetch, before)

    def delete(self, name_or_id: str, *, missing_ok: bool = False) -> None:
        self._c.request("DELETE", f"/v1/volumes/{_volume_segment(name_or_id)}",
                        query={"missing_ok": _flag(missing_ok)})

    def rename(self, old_name: str, new_name: str) -> Volume:
        _volume_segment(new_name)
        return Volume(self._c, self._c.request("PATCH", f"/v1/volumes/{_volume_segment(old_name)}",
                                               json={"name": new_name}))

    def temp(self) -> Volume:
        """A temporary volume, deleted on ``close()`` / leaving ``with`` (and by
        the server 10 minutes after the last heartbeat)::

            with pt.volumes.temp() as vol:
                ...
        """
        v = Volume(self._c, self._c.request("POST", "/v1/volumes", json={"temporary": True}))
        v._start_heartbeat()
        return v

    def limits(self) -> Dict[str, Any]:
        """This org's volume limits and current usage."""
        return dict(self._c.request("GET", "/v1/volumes/limits"))

    def s3_credentials(self, *, volume: Optional[str] = None, prefix: Optional[str] = None,
                       access: Optional[str] = None, ttl_seconds: Optional[int] = None,
                       max_object_bytes: Optional[int] = None, content_types: Optional[List[str]] = None) -> Dict[str, Any]:
        """Credentials for the volume S3 API (volumes are buckets, file paths are keys). With no
        arguments: this API key's own credential. With ``volume``: a scoped credential for that one
        bucket, keys under ``prefix``, ``access`` ``"read"`` (default) or ``"read-write"``, expiring
        after ``ttl_seconds`` (default 3600, at most 604800), and optionally the largest object and
        the Content-Types a write may have. It dies with this key, its expiry, or the volume."""
        return dict(self._c.request("POST", "/v1/volumes/s3-credentials", json=_s3_credential_body(
            volume, prefix, access, ttl_seconds, max_object_bytes, content_types)))

    def s3_config(self, name_or_id: str) -> Dict[str, Any]:
        """A volume's S3 bucket configuration: ``cors``, ``lifecycle`` and ``upload`` limits (``{}`` for none)."""
        return dict(self._c.request("GET", f"/v1/volumes/{_volume_segment(name_or_id)}/s3-config"))

    def set_s3_config(self, name_or_id: str, config: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        """Replace a volume's S3 bucket configuration; ``None`` or ``{}`` clears it."""
        return dict(self._c.request("PUT", f"/v1/volumes/{_volume_segment(name_or_id)}/s3-config", json=config or {}))


class SandboxVolume:
    """One mount on one sandbox, addressed by mount path (or ``vm_…`` id).
    Creating the handle makes no request."""

    def __init__(self, client: Any, sandbox_id: str, mount: str):
        _mount_segment(mount)
        self._c = client
        self.sandbox_id = sandbox_id
        self.mount = mount

    @property
    def _base(self) -> str:
        return (f"/v1/sandboxes/{_resource_id_segment(self.sandbox_id, 'sandbox id')}"
                f"/volumes/{_mount_segment(self.mount)}")

    def info(self) -> Dict[str, Any]:
        """The mount's state, generation, dirty bytes and last commit."""
        return dict(self._c.request("GET", self._base))

    def commit(self, *, wait: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Commit now and wait until durable in S3 (and merged, when another
        writer got there first). A commit still running is polled until it
        lands, for up to ``timeout`` seconds (default 15 min) in all; past that
        a :class:`PlatinumTimeoutError` names its ``command_id``, and the commit
        carries on. ``commit_failed`` is retried a few times first. A read-only
        mount raises :class:`ReadOnlyMountError`."""
        path = f"{self._base}/commit"
        if not wait:
            return dict(_sync_commit_retry(lambda: self._c._request_once(
                "POST", path, json={"wait": False}, timeout=_LONG_CALL_S)))
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        def attempt() -> Any:
            command_id: Optional[str] = None
            while True:
                body, headers = _commit_poll(deadline, command_id, path)
                r = self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_LONG_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_id = out.get("command_id") or command_id

        return dict(_sync_commit_retry(attempt))

    def pull(self, *, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Commit pending changes, then switch the mount to the latest head.
        A pull still running is polled until it lands, for up to ``timeout``
        seconds (default 15 min) in all; past that a
        :class:`PlatinumTimeoutError` names its ``command_id``, and the pull
        carries on. Raises :class:`VolumeBusyError` (with ``holders``) while a
        process holds a file open on it."""
        path = f"{self._base}/pull"
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        def attempt() -> Any:
            command_id: Optional[str] = None
            while True:
                body, headers = _pull_poll(deadline, command_id, path)
                r = self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_LONG_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_id = out.get("command_id") or command_id

        return dict(_sync_commit_retry(attempt))

    def detach(self, *, commit: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Unmount, committing first unless ``commit=False``, and wait until the
        volume is out of the sandbox. A detach still running after 20 s is
        followed until it is over, for up to ``timeout`` seconds (default 15
        min) in all; past that a :class:`PlatinumTimeoutError` names its
        ``command_id`` when it is known, and the detach carries on. ``commit``
        is the commit the detach made; ``None`` when it made none, or for one
        that took longer than 20 s when that cannot be told. Raises
        :class:`VolumeBusyError` (with ``holders``) while a process holds a file
        open, and a :class:`ConflictError` (``detach_interrupted``) when the
        sandbox started again meanwhile, with the volume mounted anew. ``note``,
        when there is one, says what is left to do in the sandbox."""
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)
        command_id: Optional[str] = None
        first: Dict[str, Any] = {}  # the first and the last answer of the API
        running: Dict[str, Any] = {}

        def call(method: str, base: str, **kw: Any) -> Any:
            left = _detach_left(deadline, command_id, self._base)
            try:
                if method == "DELETE":
                    return self._c._request_unless(_detach_goes_on, method, base, timeout=left, **kw)
                return self._c.request(method, base, timeout=left, **kw)
            except PlatinumTimeoutError:
                if time.monotonic() < deadline:
                    raise
                raise _detach_late(command_id, self._base) from None

        drop: Dict[str, Any] = {"query": {"commit": "true" if commit else "false"}, "raw_response": True}
        base, sent, refused = self._base, False, 0
        try:
            while True:
                try:
                    r = call("DELETE", base, **drop)
                    sent, answer = True, r.json()
                    if r.status_code != 202 and (not first or answer["commit"]):
                        return dict(answer)
                    running = answer
                    if r.status_code != 202:
                        break
                    command_id = running["command_id"]
                    first = first or running
                except PlatinumError as e:
                    if not _detach_goes_on(e):
                        raise
                    sent = True
                    now = call("GET", base)
                    if not _detach_runs(first.get("mount", {}), now, command_id, self._base):
                        # No detach runs: a refusal like any other, retried as the client does.
                        if refused >= self._c._retries:
                            raise e
                        refused += 1
                        time.sleep(_detach_pause(deadline))
                        continue
                    first = first or {"mount": now}
                base = SandboxVolume(self._c, self.sandbox_id, first["mount"]["id"])._base
                time.sleep(_detach_pause(deadline))
                while _detach_runs(first["mount"], call("GET", base), command_id, self._base):
                    time.sleep(_detach_pause(deadline))
                # mounted again: once more, to finish it or to say why
        except NotFoundError as e:
            if not sent:
                raise
            _mount_out(e)
        if not commit or not first:
            return _detach_answer(None, running)
        commits = f"/v1/volumes/{first['mount']['volume_id']}/commits"
        try:
            page = (call("GET", commits, query={"limit": 200, "include_side": "true"}))["commits"]
            own = _detach_commit_id(page, first)
            # The list leaves out which paths a commit replaced or skipped.
            return _detach_answer(_detach_commit(call("GET", f"{commits}/{own}"), page) if own else None, running)
        except PlatinumError:  # no time left, or a key that cannot read the volume
            return _detach_answer(None, running)


class _SandboxVolumes:
    """``sbx.volumes`` — mount, unmount and commit volumes on a running sandbox."""

    def __init__(self, sbx: Any):
        self._c = sbx._c
        self._id = sbx.id

    def attach(self, path: str, volume: Any, *, share: Optional[str] = None, share_fallback: Optional[str] = None,
               required: Optional[bool] = None) -> Dict[str, Any]:
        """Mount a volume at ``path``. Waits up to 30 s; a slower mount comes
        back with ``state: "pending"``. The path travels in the body (the URL
        segment is a placeholder), since scoped keys are refused ``%`` in a path.

        A refused (429/503) or dropped request is sent again: the API answers
        an identical attach with the mount it already made.

        ``share`` (``"node"`` or ``"private"``) and ``share_fallback``
        (``"refuse"`` or ``"private"``) are accepted and ignored; see
        :meth:`VolumeMountSpec.share`.

        ``required=False``: an attach that cannot be prepared answers with the
        mount held (``state`` ``"pending"`` or ``"failed"`` with a ``code``)
        instead of an error; the platform attaches it once it can."""
        body = _attach_body(path, volume, share, share_fallback, required)
        return dict(_sync_while_refused(lambda: self._c._request_once(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/volumes/{_ATTACH_SEGMENT}",
            json=body, timeout=60.0), _ATTACH_RETRY_BUDGET_S, dropped=3))

    def detach(self, path: str, *, commit: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:
        """Unmount the volume at ``path``; see :meth:`SandboxVolume.detach`."""
        return self.get(path).detach(commit=commit, timeout=timeout)

    def list(self) -> List[Dict[str, Any]]:
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/volumes")
        return list(r.get("mounts") or [])

    def get(self, path: str) -> SandboxVolume:
        """A handle for the mount at ``path`` (no request is made)."""
        return SandboxVolume(self._c, self._id, path)


# ───────────────────────── async ─────────────────────────


async def _async_while_refused(fn: Callable[[], Any], budget_s: float, dropped: int = 0) -> Any:
    """Retry a call the server refused (429/503), for up to budget_s in all, and up
    to ``dropped`` whose connection was refused or cut (the API restarting)."""
    until = time.monotonic() + budget_s
    attempt = 0
    while True:
        try:
            return await fn()
        except PlatinumError as e:
            wait = _retry_wait(e, attempt)
            cut = isinstance(e, PlatinumConnectionError) and dropped > 0
            dropped -= int(cut)
            if (not _refused(e) and not cut) or time.monotonic() + wait > until:
                raise
            await asyncio.sleep(wait)
            attempt += 1


async def _async_commit_retry(fn: Callable[[], Any]) -> Any:
    attempt = 0
    while True:
        try:
            return await fn()
        except CommitFailedError as e:
            if not e.retryable or attempt >= _COMMIT_RETRIES:
                raise
            await asyncio.sleep(_commit_backoff(e, attempt))
            attempt += 1


class AsyncVolume(_VolumeBase):
    """Async twin of :class:`Volume`."""

    def __init__(self, client: Any, data: Dict[str, Any]):
        super().__init__(client, data)
        self.files = _AsyncVolumeFiles(self)
        self._hb: Optional["asyncio.Task[None]"] = None

    async def refresh(self) -> "AsyncVolume":
        self._data = await self._c.request("GET", self._base)
        return self

    async def rename(self, new_name: str) -> "AsyncVolume":
        _volume_segment(new_name)
        self._data = await self._c.request("PATCH", self._base, json={"name": new_name})
        return self

    async def delete(self, *, missing_ok: bool = False) -> None:
        await self._c.request("DELETE", self._base, query={"missing_ok": _flag(missing_ok)})
        # Only once it is gone: see Volume.delete.
        self._stop_heartbeat()

    async def history(self, *, limit: Optional[int] = None, before: Optional[str] = None,
                      include_side: bool = False) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._base}/commits",
                                          query={"limit": limit, "before": before,
                                                 "include_side": _flag(include_side)}))

    async def diff_page(self, *, from_: Optional[str] = None, to: Optional[str] = None, path: Optional[str] = None,
                        limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._base}/diff", query={
            "from": from_, "to": to, "path": None if path is None else _abs_path(path),
            "limit": limit, "cursor": cursor}))

    async def diff(self, *, from_: Optional[str] = None, to: Optional[str] = None,
                   path: Optional[str] = None) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        while True:
            page = await self.diff_page(from_=from_, to=to, path=path, cursor=cursor)
            out.extend(page.get("changes") or [])
            cursor = page.get("next_cursor")
            if not cursor:
                return out

    async def get_commit(self, ref: str) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._base}/commits/{_ref_segment(ref)}"))

    async def tag(self, name: str, commit: Optional[str] = None) -> Dict[str, Any]:
        return dict(await self._c.request("PUT", f"{self._base}/tags/{_ref_segment(name, 'tag')}",
                                          json={"commit": commit} if commit else {}))

    async def untag(self, name: str) -> None:
        await self._c.request("DELETE", f"{self._base}/tags/{_ref_segment(name, 'tag')}")

    async def tags(self) -> List[Dict[str, Any]]:
        return list((await self._c.request("GET", f"{self._base}/tags")).get("tags") or [])

    async def restore(self, ref: str) -> Dict[str, Any]:
        c = await self._c.request("POST", f"{self._base}/restore", json={"to": ref})
        self._data["head_commit_id"] = c.get("id", self.head_commit_id)
        return dict(c)

    async def convert(self, to: str, *, dry_run: bool = False) -> Dict[str, Any]:
        return dict(await self._c.request("POST", f"{self._base}/convert", json=_convert_body(to, dry_run)))

    async def conversion(self) -> Dict[str, Any]:
        r = dict(await self._c.request("GET", f"{self._base}/convert"))
        if r.get("type"):
            self._data["type"] = r["type"]
        return r

    async def redact(self, commits: List[str], *, reason: str, dry_run: bool = False,
                     confirm_data_loss: bool = False) -> Dict[str, Any]:
        return dict(await self._c.request("POST", f"{self._base}/redactions", json=_redact_body(commits, reason, dry_run, confirm_data_loss)))

    async def redaction(self, redaction_id: str) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._base}/redactions/{quote(redaction_id, safe='')}"))

    async def fork(self, name: str, *, at: Optional[str] = None) -> "AsyncVolume":
        _volume_segment(name)
        body: Dict[str, Any] = {"name": name}
        if at:
            body["at"] = at
        return AsyncVolume(self._c, await self._c.request("POST", f"{self._base}/fork", json=body))

    async def mounts(self) -> List[Dict[str, Any]]:
        return list((await self._c.request("GET", f"{self._base}/mounts")).get("mounts") or [])

    async def health(self, *, probe: bool = True) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._base}/health", query=None if probe else {"probe": "false"}))

    async def commit(self, *, mount_id: Optional[str] = None, timeout: Optional[float] = None) -> Dict[str, Any]:
        path = f"{self._base}/commit"
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        async def attempt() -> Any:
            command_ids: Optional[List[str]] = None
            while True:
                body, headers = _publish_poll(deadline, command_ids, mount_id, path)
                r = await self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_PUBLISH_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_ids = out.get("command_ids") or command_ids

        r = dict(await _async_commit_retry(attempt))
        if r.get("head_commit_id"):
            self._data["head_commit_id"] = r["head_commit_id"]
        return dict(r)

    async def wait_for(self, commit_id: str, *, mount_id: Optional[str] = None, timeout: float = 60.0) -> Dict[str, Any]:
        path, end = _wait_path(self._base, mount_id), time.monotonic() + timeout
        while True:
            left = max(0.0, min(50.0, end - time.monotonic()))
            try:
                return dict(await self._c._request_once("GET", path, query={"commit": commit_id, "timeout": f"{left:.1f}"}, timeout=left + 15))
            except PlatinumError as e:
                if e.status != 408:
                    raise
                if time.monotonic() >= end:
                    raise PlatinumTimeoutError(e.body, f"{commit_id} was not applied within {timeout:g} s", "wait_timeout") from None

    def _start_heartbeat(self) -> None:
        route = f"{self._base}/heartbeat"

        async def beat() -> None:
            while True:
                await asyncio.sleep(_TEMP_HEARTBEAT_S)
                try:
                    await self._c.request("POST", route)
                except Exception:
                    pass

        self._hb = asyncio.get_running_loop().create_task(beat())

    def _stop_heartbeat(self) -> None:
        if self._hb is not None:
            self._hb.cancel()
            self._hb = None

    async def aclose(self) -> None:
        """Delete a temporary volume and stop heartbeating. Also run by ``async with``.

        A temporary volume that is still mounted is refused with
        :class:`VolumeBusyError` and keeps heartbeating: detach it, then close again."""
        if self.temporary:
            await self.delete(missing_ok=True)
        self._stop_heartbeat()

    async def __aenter__(self) -> "AsyncVolume":
        return self

    async def __aexit__(self, *a: object) -> None:
        # See Volume.__exit__.
        try:
            await self.aclose()
        finally:
            self._stop_heartbeat()


class _AsyncVolumeUpload(VolumeUploader):
    """``async with vol.files.upload() as up:`` or ``await vol.files.upload(fill)``."""

    def __init__(self, files: "_AsyncVolumeFiles", fill: Optional[Callable[[VolumeUploader], Any]],
                 overwrite: bool, concurrency: int):
        super().__init__()
        self._vf = files
        self._fill = fill
        self._overwrite = overwrite
        self._concurrency = concurrency
        self.result: Optional[Dict[str, Any]] = None

    async def _go(self) -> Dict[str, Any]:
        if self._fill is not None:
            r = self._fill(self)
            if asyncio.iscoroutine(r):
                await r
        self.result = await self._vf._run_upload(self, self._overwrite, self._concurrency)
        return self.result

    def __await__(self) -> Any:
        return self._go().__await__()

    async def __aenter__(self) -> "_AsyncVolumeUpload":
        return self

    async def __aexit__(self, exc_type: Any, *a: object) -> None:
        if exc_type is None:
            self.result = await self._vf._run_upload(self, self._overwrite, self._concurrency)


class _AsyncVolumeFiles:
    """Async twin of ``vol.files``."""

    def __init__(self, vol: AsyncVolume):
        self._v = vol
        self._c = vol._c

    async def list(self, path: str = "/", *, recursive: bool = False, at: Optional[str] = None,
                   limit: Optional[int] = None) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        while True:
            r = await self.list_page(path, recursive=recursive, at=at, limit=limit, cursor=cursor)
            out.extend(r["entries"])
            cursor = r["next_cursor"]
            if limit is not None and len(out) >= limit:
                return out[:limit]
            if not cursor:
                return out
            at = at or r["commit_id"]

    async def list_page(self, path: str = "/", *, recursive: bool = False, at: Optional[str] = None,
                        limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return _file_page(await self._c.request("GET", f"{self._v._base}/files",
                                                query=_files_query(path, recursive, at, limit, cursor)))

    async def stat(self, path: str, *, at: Optional[str] = None) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._v._base}/files/stat",
                                          query={"path": _abs_path(path), "at": at}))

    async def usage(self, path: str = "/", *, at: Optional[str] = None) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"{self._v._base}/files/usage",
                                          query={"path": _abs_path(path), "at": at}))

    async def read(self, path: str, *, at: Optional[str] = None, offset: Optional[int] = None,
                   length: Optional[int] = None, timeout: Optional[float] = None) -> bytes:
        return await _aread_whole(lambda: self._c._request_once(
            "GET", f"{self._v._base}/files/content", query={"path": _abs_path(path), "at": at},
            headers=_range_header(offset, length), raw_response=True, timeout=timeout), path)

    async def read_text(self, path: str, *, at: Optional[str] = None, encoding: str = "utf-8") -> str:
        return (await self.read(path, at=at)).decode(encoding)

    async def read_stream(self, path: str, *, at: Optional[str] = None, offset: Optional[int] = None,
                          length: Optional[int] = None, chunk_size: int = VOLUME_BLOCK_SIZE,
                          timeout: Optional[float] = None) -> AsyncIterator[bytes]:
        """``async for chunk in vol.files.read_stream("/big.bin"): ...`` without
        holding the whole file in memory."""
        route = f"{self._v._base}/files/content"
        params = {k: v for k, v in {"path": _abs_path(path), "at": at}.items() if v}
        async with self._c._http.stream("GET", self._c.api_url + route, params=params,
                                        headers=_range_header(offset, length), timeout=timeout) as r:
            if r.status_code >= 400:
                await r.aread()
                raise _error_from_response("GET", route, r.status_code, _body_of(r))
            async for chunk in r.aiter_bytes(chunk_size):
                yield chunk

    async def write(self, path: str, data: _Data, *, overwrite: bool = True, mode: Optional[int] = None,
                    timeout: Optional[float] = None) -> Dict[str, Any]:
        _abs_path(path)
        body = _write_body(data)
        if len(body) > VOLUME_MAX_PUT_BYTES:
            up = VolumeUploader().file(body, path, mode=mode)
            r = await self._run_upload(up, overwrite, _BLOCK_PUT_CONCURRENCY)
            r.update({"path": path, "size": len(body)})
            return r
        return _saw_head(self._v, await self._c.request(
            "PUT", f"{self._v._base}/files/content",
            query={"path": path, "overwrite": "true" if overwrite else "false", "mode": _octal(mode)},
            content=bytes(body), headers={"content-type": "application/octet-stream"},
            timeout=timeout if timeout is not None else _LONG_CALL_S))

    async def uploads(self) -> List[Dict[str, Any]]:
        """Upload plans on this volume that have not committed, been cancelled or lapsed."""
        return list((await self._c.request("GET", f"{self._v._base}/files/upload")).get("uploads") or [])

    async def cancel_upload(self, upload_id: str) -> None:
        """Cancel an upload plan: frees its slot and its reserved bytes. A no-op on one that already ended."""
        await self._c.request("DELETE", f"{self._v._base}/files/upload/{_resource_id_segment(upload_id, 'upload id')}")

    async def _cancel_plan(self, uid: str) -> None:
        try:
            await asyncio.wait_for(self._c.request("DELETE", f"{self._v._base}/files/upload/{uid}", timeout=15.0), 20.0)
        except BaseException:  # noqa: BLE001 - best effort, also while being cancelled
            pass

    def upload(self, fill: Optional[Callable[[VolumeUploader], Any]] = None, *, overwrite: bool = False,
               concurrency: int = _BLOCK_PUT_CONCURRENCY, base_id: Optional[str] = None) -> _AsyncVolumeUpload:
        """``await vol.files.upload(lambda up: up.dir("./d", "/d"))``, or::

            async with vol.files.upload(overwrite=True) as up:
                up.file("./a.bin", "/a.bin")
            print(up.result)

        ``base_id``: as for the sync client, the upload lands only on that
        commit, on the head, or raises ``head_moved``.
        """
        u = _AsyncVolumeUpload(self, fill, overwrite, concurrency)
        u._base_id = base_id
        return u

    async def _run_upload(self, up: VolumeUploader, overwrite: bool, concurrency: int) -> Dict[str, Any]:
        base = self._v._base
        commits: List[Dict[str, Any]] = []
        counts = [0, 0]
        pacer = _AsyncPacer(concurrency)
        width = asyncio.Semaphore(max(1, concurrency))
        for i, batch in enumerate(_upload_batches(up)):
            hashes = await asyncio.gather(*(asyncio.to_thread(_hash_blocks, f) for f in batch))
            body, where = _plan_body(batch, list(hashes), up._dirs if i == 0 else [], overwrite,
                                     up._removes if i == 0 else [])
            _with_base_id(up, body)
            failed: List[BaseException] = []

            async def put(uid: str, sha: str, where: _Where = where, failed: List[BaseException] = failed) -> None:
                if sha not in where:
                    raise PlatinumError(0, {"sha": sha}, f"server asked for block {sha} that is not in this upload",
                                        "bad_request")
                f, off, n = where[sha]
                route = f"{base}/files/upload/{uid}/blocks/{_resource_id_segment(sha, 'block sha')}"
                attempt = 0
                async with width:
                    while True:
                        if failed:
                            return
                        await pacer.acquire()
                        try:
                            chunk = await asyncio.to_thread(_read_slice, f, off, n)
                            await self._c._request_once("PUT", route, content=chunk,
                                                  headers={"content-type": "application/octet-stream"},
                                                  timeout=pacer.timeout(n))
                            pacer.landed(n)
                        except PlatinumError as e:
                            attempt += 1
                            if not _transient(e) or attempt >= _UPLOAD_RETRIES:
                                raise
                            if isinstance(e, (PlatinumTimeoutError, PlatinumConnectionError)):
                                pacer.stalled()
                            wait = _retry_wait(e, attempt - 1)
                        else:
                            counts[0] += 1
                            counts[1] += n
                            return
                        finally:
                            await pacer.release()
                        await asyncio.sleep(wait)

            async def put_all(uid: str, shas: List[str], failed: List[BaseException] = failed) -> None:
                async def one(sha: str) -> None:
                    try:
                        await put(uid, sha)
                    except Exception as e:  # no new block starts; the ones in flight finish
                        failed.append(e)
                await asyncio.gather(*(one(s) for s in sorted(set(shas))))
                if failed:
                    raise failed[0]

            # A gateway restart loses the plan (404): plan again; stored blocks are not
            # resent. That goes on while each plan has less left to send than the one
            # before, and three times without that.
            stale, left = 0, -1
            while True:
                plan = await _async_while_refused(lambda: self._c._request_once(
                    "POST", f"{base}/files/upload", json=body, timeout=_LONG_CALL_S), _PLAN_WAIT_BUDGET_S, 3)
                uid = _resource_id_segment(plan["upload_id"], "upload id")
                route = f"{base}/files/upload/{uid}/commit"
                n_left = len(plan.get("missing") or [])
                stale = 0 if left < 0 or n_left < left else stale + 1
                left = n_left
                try:
                    _confirm_removes(body, plan)
                    _confirm_base_id(body, plan)
                    await put_all(uid, plan.get("missing") or [])
                    attempt = 0
                    while True:
                        try:
                            commits.append(await _async_commit_retry(lambda: _async_while_refused(
                                lambda: self._c._request_once("POST", route, json=_with_base_id(up, {}), timeout=_LONG_CALL_S),
                                _RETRY_WAIT_CAP_S * _UPLOAD_RETRIES)))
                            break
                        except PlatinumError as e:
                            missing = _missing_from(e)
                            if not missing or attempt >= 2:
                                raise
                            attempt += 1
                            await put_all(uid, missing)
                    break
                except BaseException as e:
                    # A failed or cancelled upload must not hold one of the org's
                    # upload slots, or its reserved bytes, until it lapses.
                    if not _plan_released(e):
                        await self._cancel_plan(uid)
                    if not isinstance(e, Exception) or not _plan_lost(e) or stale >= 3:
                        raise
                    failed.clear()
        if commits and commits[-1].get("head_commit_id"):
            self._v._data["head_commit_id"] = commits[-1]["head_commit_id"]
        return _upload_result(commits, len(up._files), counts[0], counts[1])

    async def copy(self, src: str, dst: str, *, recursive: bool = False, overwrite: bool = False) -> Dict[str, Any]:
        return _saw_head(self._v, await self._c.request("POST", f"{self._v._base}/files/copy", json={
            "src": _abs_path(src, "src"), "dst": _abs_path(dst, "dst"), "recursive": recursive, "overwrite": overwrite}))

    async def move(self, src: str, dst: str, *, overwrite: bool = False) -> Dict[str, Any]:
        return _saw_head(self._v, await self._c.request("POST", f"{self._v._base}/files/move", json={
            "src": _abs_path(src, "src"), "dst": _abs_path(dst, "dst"), "overwrite": overwrite}))

    async def remove(self, path: str, *, recursive: bool = False) -> Dict[str, Any]:
        return _saw_head(self._v, await self._c.request("DELETE", f"{self._v._base}/files",
                                          query={"path": _abs_path(path), "recursive": _flag(recursive)}))


class AsyncVolumeListing:
    """``await dn.volumes.list()`` is the first page; ``async for v in
    dn.volumes.list()`` walks every volume."""

    def __init__(self, fetch: Callable[[Optional[str]], Any], before: Optional[str]):
        self._fetch = fetch
        self._before = before

    async def page(self) -> VolumePage:
        p: VolumePage = await self._fetch(self._before)
        return p

    def __await__(self) -> Any:
        return self.page().__await__()

    async def __aiter__(self) -> Any:
        before = self._before
        while True:
            p = await self._fetch(before)
            for v in p.volumes:
                yield v
            if not p.next_cursor or not p.volumes:
                return
            before = p.next_cursor


class _AsyncTempVolume:
    """``async with dn.volumes.temp() as vol:`` or ``vol = await dn.volumes.temp()``."""

    def __init__(self, owner: "_AsyncVolumes"):
        self._owner = owner
        self._vol: Optional[AsyncVolume] = None

    async def _create(self) -> AsyncVolume:
        c = self._owner._c
        v = AsyncVolume(c, await c.request("POST", "/v1/volumes", json={"temporary": True}))
        v._start_heartbeat()
        self._vol = v
        return v

    def __await__(self) -> Any:
        return self._create().__await__()

    async def __aenter__(self) -> AsyncVolume:
        return await self._create()

    async def __aexit__(self, *a: object) -> None:
        if self._vol is not None:
            await self._vol.__aexit__(*a)


class _AsyncVolumes:
    def __init__(self, client: Any):
        self._c = client

    async def open(self, name: str, *, type: Optional[str] = None, sync_mode: Optional[str] = None, retention: Optional[Dict[str, Any]] = None) -> AsyncVolume:
        if _VOLUME_ID.match(str(name or "")):
            return await self.get(name)
        return AsyncVolume(self._c, await self._c.request("PUT", f"/v1/volumes/{_volume_segment(name)}", json={**_type_body(type, sync_mode), **_retention_body(retention)}))

    async def create(self, name: str, *, type: Optional[str] = None, sync_mode: Optional[str] = None, retention: Optional[Dict[str, Any]] = None) -> AsyncVolume:
        _volume_segment(name)
        return AsyncVolume(self._c, await self._c.request("POST", "/v1/volumes", json=_create_body(name, type, sync_mode, retention)))

    async def set_sync_mode(self, name_or_id: str, sync_mode: str) -> AsyncVolume:
        return AsyncVolume(self._c, await self._c.request("PATCH", f"/v1/volumes/{_volume_segment(name_or_id)}", json={"sync_mode": sync_mode}))

    async def set_retention(self, name_or_id: str, retention: Optional[Dict[str, Any]]) -> AsyncVolume:
        return AsyncVolume(self._c, await self._c.request("PATCH", f"/v1/volumes/{_volume_segment(name_or_id)}", json={"retention": retention}))

    async def get(self, name_or_id: str) -> AsyncVolume:
        return AsyncVolume(self._c, await self._c.request("GET", f"/v1/volumes/{_volume_segment(name_or_id)}"))

    def list(self, *, limit: Optional[int] = None, before: Optional[str] = None,
             include_temporary: bool = False) -> AsyncVolumeListing:
        async def fetch(cursor: Optional[str]) -> VolumePage:
            r = await self._c.request("GET", "/v1/volumes", query={
                "limit": limit, "before": cursor, "include_temporary": _flag(include_temporary)})
            return VolumePage([AsyncVolume(self._c, d) for d in r.get("volumes") or []], r.get("next_cursor"))
        return AsyncVolumeListing(fetch, before)

    async def delete(self, name_or_id: str, *, missing_ok: bool = False) -> None:
        await self._c.request("DELETE", f"/v1/volumes/{_volume_segment(name_or_id)}",
                              query={"missing_ok": _flag(missing_ok)})

    async def rename(self, old_name: str, new_name: str) -> AsyncVolume:
        _volume_segment(new_name)
        return AsyncVolume(self._c, await self._c.request("PATCH", f"/v1/volumes/{_volume_segment(old_name)}",
                                                          json={"name": new_name}))

    def temp(self) -> _AsyncTempVolume:
        return _AsyncTempVolume(self)

    async def limits(self) -> Dict[str, Any]:
        return dict(await self._c.request("GET", "/v1/volumes/limits"))

    async def s3_credentials(self, *, volume: Optional[str] = None, prefix: Optional[str] = None,
                             access: Optional[str] = None, ttl_seconds: Optional[int] = None,
                             max_object_bytes: Optional[int] = None, content_types: Optional[List[str]] = None) -> Dict[str, Any]:
        return dict(await self._c.request("POST", "/v1/volumes/s3-credentials", json=_s3_credential_body(
            volume, prefix, access, ttl_seconds, max_object_bytes, content_types)))

    async def s3_config(self, name_or_id: str) -> Dict[str, Any]:
        return dict(await self._c.request("GET", f"/v1/volumes/{_volume_segment(name_or_id)}/s3-config"))

    async def set_s3_config(self, name_or_id: str, config: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        return dict(await self._c.request("PUT", f"/v1/volumes/{_volume_segment(name_or_id)}/s3-config", json=config or {}))


class AsyncSandboxVolume(SandboxVolume):
    """Async twin of :class:`SandboxVolume`."""

    async def info(self) -> Dict[str, Any]:  # type: ignore[override]
        return dict(await self._c.request("GET", self._base))

    async def commit(self, *, wait: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:  # type: ignore[override]
        path = f"{self._base}/commit"
        if not wait:
            return dict(await _async_commit_retry(lambda: self._c._request_once(
                "POST", path, json={"wait": False}, timeout=_LONG_CALL_S)))
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        async def attempt() -> Any:
            command_id: Optional[str] = None
            while True:
                body, headers = _commit_poll(deadline, command_id, path)
                r = await self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_LONG_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_id = out.get("command_id") or command_id

        return dict(await _async_commit_retry(attempt))

    async def pull(self, *, timeout: Optional[float] = None) -> Dict[str, Any]:  # type: ignore[override]
        path = f"{self._base}/pull"
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)

        async def attempt() -> Any:
            command_id: Optional[str] = None
            while True:
                body, headers = _pull_poll(deadline, command_id, path)
                r = await self._c._request_once("POST", path, json=body, headers=headers, raw_response=True, timeout=_LONG_CALL_S)
                out = r.json()
                if r.status_code != 202:
                    return out
                command_id = out.get("command_id") or command_id

        return dict(await _async_commit_retry(attempt))

    async def detach(self, *, commit: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:  # type: ignore[override]
        deadline = time.monotonic() + (_COMMIT_WAIT_BUDGET_S if timeout is None else timeout)
        command_id: Optional[str] = None
        first: Dict[str, Any] = {}  # the first and the last answer of the API
        running: Dict[str, Any] = {}

        async def call(method: str, base: str, **kw: Any) -> Any:
            left = _detach_left(deadline, command_id, self._base)
            try:
                if method == "DELETE":
                    return await self._c._request_unless(_detach_goes_on, method, base, timeout=left, **kw)
                return await self._c.request(method, base, timeout=left, **kw)
            except PlatinumTimeoutError:
                if time.monotonic() < deadline:
                    raise
                raise _detach_late(command_id, self._base) from None

        drop: Dict[str, Any] = {"query": {"commit": "true" if commit else "false"}, "raw_response": True}
        base, sent, refused = self._base, False, 0
        try:
            while True:
                try:
                    r = await call("DELETE", base, **drop)
                    sent, answer = True, r.json()
                    if r.status_code != 202 and (not first or answer["commit"]):
                        return dict(answer)
                    running = answer
                    if r.status_code != 202:
                        break
                    command_id = running["command_id"]
                    first = first or running
                except PlatinumError as e:
                    if not _detach_goes_on(e):
                        raise
                    sent = True
                    now = await call("GET", base)
                    if not _detach_runs(first.get("mount", {}), now, command_id, self._base):
                        # No detach runs: a refusal like any other, retried as the client does.
                        if refused >= self._c._retries:
                            raise e
                        refused += 1
                        await asyncio.sleep(_detach_pause(deadline))
                        continue
                    first = first or {"mount": now}
                base = SandboxVolume(self._c, self.sandbox_id, first["mount"]["id"])._base
                await asyncio.sleep(_detach_pause(deadline))
                while _detach_runs(first["mount"], await call("GET", base), command_id, self._base):
                    await asyncio.sleep(_detach_pause(deadline))
                # mounted again: once more, to finish it or to say why
        except NotFoundError as e:
            if not sent:
                raise
            _mount_out(e)
        if not commit or not first:
            return _detach_answer(None, running)
        commits = f"/v1/volumes/{first['mount']['volume_id']}/commits"
        try:
            page = (await call("GET", commits, query={"limit": 200, "include_side": "true"}))["commits"]
            own = _detach_commit_id(page, first)
            # The list leaves out which paths a commit replaced or skipped.
            return _detach_answer(_detach_commit(await call("GET", f"{commits}/{own}"), page) if own else None, running)
        except PlatinumError:  # no time left, or a key that cannot read the volume
            return _detach_answer(None, running)


class _AsyncSandboxVolumes:
    def __init__(self, sbx: Any):
        self._c = sbx._c
        self._id = sbx.id

    async def attach(self, path: str, volume: Any, *, share: Optional[str] = None, share_fallback: Optional[str] = None,
                     required: Optional[bool] = None) -> Dict[str, Any]:
        body = _attach_body(path, volume, share, share_fallback, required)
        return dict(await _async_while_refused(lambda: self._c._request_once(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/volumes/{_ATTACH_SEGMENT}",
            json=body, timeout=60.0), _ATTACH_RETRY_BUDGET_S, dropped=3))

    async def detach(self, path: str, *, commit: bool = True, timeout: Optional[float] = None) -> Dict[str, Any]:
        return await self.get(path).detach(commit=commit, timeout=timeout)

    async def list(self) -> List[Dict[str, Any]]:
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/volumes")
        return list(r.get("mounts") or [])

    def get(self, path: str) -> AsyncSandboxVolume:
        """A handle for the mount at ``path`` (no request is made)."""
        return AsyncSandboxVolume(self._c, self._id, path)


# ── file reads that are never short ──
#
# The server streams a file read with its exact length in X-Pt-Content-Length
# (a streamed response carries no Content-Length). A connection that breaks
# mid-body raises PlatinumConnectionError from the request, and a body shorter
# than the header is refused here: either way the read is sent again, and after
# _READ_ATTEMPTS a short file is an error, never a return value.

from . import PlatinumConnectionError  # noqa: E402

_READ_ATTEMPTS = 3


def _whole_body(r: Any, path: str) -> bytes:
    body = r.content
    declared = r.headers.get("x-pt-content-length")
    if declared is not None and declared.isdigit() and len(body) != int(declared):
        raise PlatinumConnectionError(None, f"read {path}: got {len(body)} of {declared} bytes")
    return bytes(body)


def _read_whole(send: Callable[[], Any], path: str) -> bytes:
    for attempt in range(_READ_ATTEMPTS):
        try:
            return _whole_body(send(), path)
        except PlatinumConnectionError:
            if attempt == _READ_ATTEMPTS - 1:
                raise
            time.sleep(0.5 * (attempt + 1))
    raise AssertionError("unreachable")


async def _aread_whole(send: Callable[[], Any], path: str) -> bytes:
    for attempt in range(_READ_ATTEMPTS):
        try:
            return _whole_body(await send(), path)
        except PlatinumConnectionError:
            if attempt == _READ_ATTEMPTS - 1:
                raise
            await asyncio.sleep(0.5 * (attempt + 1))
    raise AssertionError("unreachable")
