"""Platinum Python SDK — client for hardware-isolated sandbox microVMs.

Quick start:

    from platinum import Platinum
    dn = Platinum(token="pt_live_...", api_url="https://api.platinum.dev")

    sbx = dn.sandboxes.create(template="pt-base", wait_for_running=True)
    print(sbx.exec(["uname", "-a"]).stdout)
    print(sbx.expose(8000)["url"])
    sbx.delete()

Inline declarative image — build + boot in one call (cache-hit on repeat):

    from platinum import Platinum, Template
    image = Template.from_python_image("3.12-slim").pip_install(["fastapi", "uvicorn"])
    sbx = dn.sandboxes.create(image=image, env={"PORT": "8080"},
                              wait_for_running=True, wait_timeout_ms=600_000)

The client is synchronous (httpx.Client). It performs no automatic retries —
a 429 or a failed create is surfaced to the caller, never silently retried.
"""

from __future__ import annotations

import copy
import base64
import codecs
import json as _json
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Literal, Optional, Tuple, Union, cast

import httpx

__all__ = [
    "Platinum", "Sandbox", "Template", "ExecResult",
    # managed processes
    "Process", "ProcessLogs", "ProcessEvent",
    # errors
    "PlatinumError", "ValidationError", "AuthenticationError", "ForbiddenError",
    "NotFoundError", "ConflictError", "QuotaExceededError", "RateLimitError", "ServerError",
    "PlatinumTimeoutError", "PlatinumConnectionError", "JuicefsManualRecoveryRequiredError",
    "AtomicReplaceUnsupportedError",
    "ALL_TRAFFIC",
    "serialize_network",
    # volume capacity — GiB (2**30 bytes) everywhere
    "VOLUME_GIB_BYTES", "volume_gib_to_bytes", "volume_size_gib",
    # exec
    "MAX_EXEC_TIMEOUT_MS",
]

# Default per-request timeout (seconds). Share/file bulk I/O overrides per call.
_DEFAULT_TIMEOUT = 60.0
_SHARE_TIMEOUT = 5 * 60.0

_Bytes = Union[bytes, bytearray, str]


#: 2**30 bytes: a volume's ``size_gib`` always means gibibytes, never 10**9 bytes.
VOLUME_GIB_BYTES = 1024 ** 3

#: The longest an ``exec`` / ``sh`` / ``run_code`` call can actually run.
#:
#: This is the EDGE's budget, not a product choice. The hosted API sits behind a
#: reverse proxy whose ``response_header_timeout`` is 90 s, itself under the
#: CDN's ~100 s origin ceiling. A request the origin has not answered by then
#: has its response replaced with an HTML error page, so a typed client gets
#: markup and no ``code``. Measured against the hosted API: a 30 s command
#: returned in 30.2 s, a 110 s command died at 90.2 s with an HTML 504.
#:
#: A larger ``timeout_ms`` is not refused — the API accepts it and clamps the
#: command's deadline to this, then reports the clamp on the result
#: (``timeout_ms`` / ``timeout_ms_clamped``). Nothing that runs inside the
#: budget changes. Past it you get a normal timed-out ``ExecResult`` instead of
#: an edge error page.
#:
#: Work that genuinely needs longer belongs on ``sbx.process`` — a managed
#: process is started in one short request, outlives it, and is polled for
#: output.
MAX_EXEC_TIMEOUT_MS = 85_000


def volume_gib_to_bytes(gib: int) -> int:
    """GiB (2**30 bytes) -> bytes, so no caller reaches for 10**9 by accident."""
    return gib * VOLUME_GIB_BYTES


def volume_size_gib(volume: dict[str, Any]) -> Optional[int]:
    """Declared capacity in GiB (2**30 bytes).

    Reads ``size_gib`` (the volumes API), falling back to the ``capacity.gib``
    and ``size_gb`` fields older responses carried.
    """
    capacity = volume.get("capacity")
    for value in (volume.get("size_gib"), capacity.get("gib") if isinstance(capacity, dict) else None,
                  volume.get("size_gb")):
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


#: Above this, ``upload`` of bytes or a real file uses a multipart upload.
_MULTIPART_THRESHOLD = 64 * 1024 * 1024


class _MultipartSource:
    """Random-access reader over bytes, a path, or a real file object. Parts are
    read with ``os.pread`` so concurrent workers never share a file offset."""

    def __init__(self, source: Any):
        self._bytes: Optional[memoryview] = None
        self._fd: Optional[int] = None
        self._owned = False
        if isinstance(source, (bytes, bytearray, memoryview)):
            self._bytes = memoryview(source).cast("B")
            self.size = self._bytes.nbytes
        elif isinstance(source, (str, os.PathLike)):
            self._fd = os.open(os.fspath(source), os.O_RDONLY)
            self._owned = True
            self.size = os.fstat(self._fd).st_size
        elif hasattr(source, "fileno"):
            self._fd = source.fileno()
            self.size = os.fstat(self._fd).st_size
        else:
            raise ValueError("multipart uploads need bytes, a file path, or a real file object")

    @staticmethod
    def accepts(source: Any) -> bool:
        if isinstance(source, (bytes, bytearray, memoryview)):
            return True
        try:
            return hasattr(source, "fileno") and os.fstat(source.fileno()).st_size >= 0 and hasattr(os, "pread")
        except Exception:
            return False

    def read(self, offset: int, length: int) -> bytes:
        if self._bytes is not None:
            return bytes(self._bytes[offset:offset + length])
        out = bytearray()
        while len(out) < length:
            chunk = os.pread(self._fd, length - len(out), offset + len(out))  # type: ignore[arg-type]
            if not chunk:
                raise PlatinumError(0, None, "the file shrank while it was being uploaded", "upload_source_changed")
            out += chunk
        return bytes(out)

    def close(self) -> None:
        if self._owned and self._fd is not None:
            os.close(self._fd)
            self._fd = None


def _multipart_retryable(e: BaseException) -> bool:
    if isinstance(e, (PlatinumConnectionError, PlatinumTimeoutError)):
        return True
    return isinstance(e, PlatinumError) and (e.status == 429 or e.status >= 500)


def _multipart_part_len(session: Dict[str, Any], n: int) -> int:
    return min(int(session["part_size"]), int(session["size_bytes"]) - n * int(session["part_size"]))


def _multipart_result(done: Dict[str, Any], resumed: bool, skipped: int) -> Dict[str, Any]:
    return {**done, "resumed": resumed, "skipped_parts": skipped}


def _shared_volume_upload_headers(content: Any, content_type: Optional[str],
                                  content_length: Optional[int]) -> dict[str, str]:
    """Return explicit admission headers without ever consuming a stream.

    The Shared Volume API must know the byte count before it begins reading so
    it can atomically reserve direct-upload quota. httpx uses chunked transfer
    encoding for iterators, so callers must supply the length for those bodies.
    """
    inferred: Optional[int]
    if isinstance(content, str):
        inferred = len(content.encode("utf-8"))
    elif isinstance(content, (bytes, bytearray, memoryview)):
        inferred = memoryview(content).nbytes
    else:
        inferred = None
    length = content_length if content_length is not None else inferred
    if length is None:
        raise ValueError(
            "Shared Volume streamed uploads require content_length; the server "
            "admits writes before it starts reading the iterator."
        )
    if isinstance(length, bool) or not isinstance(length, int) or length < 0:
        raise ValueError("Shared Volume content_length must be a non-negative integer")
    if inferred is not None and content_length is not None and content_length != inferred:
        raise ValueError(
            f"Shared Volume content_length ({content_length}) does not match "
            f"the {inferred}-byte body"
        )
    headers = {"content-length": str(length)}
    if content_type:
        headers["content-type"] = content_type
    return headers


def _volume_idempotency_headers(idempotency_key: Optional[str] = None) -> dict[str, str]:
    """Return the lifecycle ``idempotency-key`` header for ONE logical call.

    Without a caller key the SDK mints one (``uuid.uuid4()``) before any I/O.
    The SDK never retries a request itself, so that key is sent exactly once;
    if the call fails, ``request`` attaches it to the raised error as
    ``err.idempotency_key`` so the caller can resend it and recover the same
    durable operation. A caller-supplied key wins and is sent as given
    (trimmed). The server ignores the header for Local and object-FUSE volumes.
    """
    if idempotency_key is None:
        return {"idempotency-key": str(uuid.uuid4())}
    key = idempotency_key.strip()
    if not key:
        raise ValueError("idempotency_key must not be empty")
    return {"idempotency-key": key}


def _attach_idempotency_key(error: "PlatinumError", headers: Optional[Dict[str, str]]) -> None:
    """Keep the key a failed request carried on its error, so a key the SDK
    minted is never lost together with the response."""
    key = (headers or {}).get("idempotency-key")
    if key and error.idempotency_key is None:
        error.idempotency_key = key


_VOLUME_REF = re.compile(r"[A-Za-z0-9._-]{1,128}")


def _volume_ref(value: str) -> str:
    """A volume id (``vol_...``) or name, checked before it becomes one URL segment."""
    ref = str(value or "")
    if _VOLUME_REF.fullmatch(ref) is None or set(ref) == {"."}:
        raise ValidationError(
            0, {"field": "volume"},
            "volume must be a volume id or a name of letters, numbers, '.', '_' or '-'",
            "invalid_resource_id")
    return ref


def _volume_mount_pending(sandbox: Any) -> bool:
    """Whether a sandbox answer still has a volume mount attaching."""
    attachments = sandbox.get("volume_attachments") if isinstance(sandbox, dict) else None
    return any(isinstance(a, dict) and a.get("state") == "pending" for a in (attachments or []))


def _volume_path(volume: str, suffix: str = "") -> str:
    return f"/v1/volumes/{_volume_ref(volume)}{suffix}"


def _volume_id(client: Any, volume: str) -> str:
    """The volume id for the older routes, which address a volume by id only.
    A name is resolved with one lookup."""
    ref = _volume_ref(volume)
    return ref if ref.startswith("vol_") else _volume_ref(client.volumes.get(ref)["id"])


async def _avolume_id(client: Any, volume: str) -> str:
    """:func:`_volume_id` for the async client."""
    ref = _volume_ref(volume)
    return ref if ref.startswith("vol_") else _volume_ref((await client.volumes.get(ref))["id"])


_VOLUME_MOUNT_KEYS = ("volume", "mount_path", "read_only", "sub_path")


def _volume_mount_spec(entry: Any) -> dict[str, Any]:
    """One ``sandboxes.create(volumes=[...])`` entry in its wire shape:
    ``{"volume": <id or name>, "mount_path": "/mnt/x", "read_only"?: bool,
    "sub_path"?: str}``. Any other key is refused rather than dropped, so a
    typo cannot turn a read-only mount into a read-write one."""
    if not isinstance(entry, dict):
        raise ValidationError(0, {"field": "volumes"},
                              "each volumes entry is a dict {volume, mount_path, read_only?, sub_path?}",
                              "invalid_volume_mount")
    unknown = sorted(k for k in entry if k not in _VOLUME_MOUNT_KEYS)
    if unknown:
        raise ValidationError(0, {"field": "volumes", "unknown": unknown},
                              f"unknown volumes entry field(s) {unknown}; use volume, mount_path, read_only, sub_path",
                              "invalid_volume_mount")
    volume, mount_path = entry.get("volume"), entry.get("mount_path")
    if not isinstance(volume, str) or not volume or not isinstance(mount_path, str) or not mount_path:
        raise ValidationError(0, {"field": "volumes"},
                              "a volumes entry needs volume (an id or name) and mount_path",
                              "invalid_volume_mount")
    out: Dict[str, Any] = {"volume": volume, "mount_path": mount_path}
    read_only = entry.get("read_only")
    if read_only is not None:
        if not isinstance(read_only, bool):
            raise ValidationError(0, {"field": "volumes"}, "read_only must be a bool", "invalid_volume_mount")
        out["read_only"] = read_only
    if entry.get("sub_path") is not None:
        out["sub_path"] = entry["sub_path"]
    return out


def _volume_reattach(volumes: Optional[str]) -> Optional[str]:
    """Clone/fork ``volumes``: ``"reattach"`` (the server default) or ``"omit"``."""
    if volumes is not None and volumes not in ("reattach", "omit"):
        raise ValidationError(0, {"field": "volumes"}, 'volumes must be "reattach" or "omit"', "invalid_volume_policy")
    return volumes


def _dict_or_none(body: Any) -> Optional[dict[str, Any]]:
    """A 204 answer parses to ``""``; a 202 carries the resource."""
    return body if isinstance(body, dict) else None


def _norm_mount_path(path: str) -> str:
    return path.rstrip("/") or "/"


def _only_detaching(mounts: List[dict[str, Any]]) -> bool:
    """True while a volume is held only by mounts already being released."""
    return bool(mounts) and all(m.get("status") == "detaching" for m in mounts)


def _find_mount(mounts: List[dict[str, Any]], sandbox_id: str, mount_path: Optional[str]) -> List[dict[str, Any]]:
    want = None if mount_path is None else _norm_mount_path(mount_path)
    return [m for m in mounts if m.get("sandbox_id") == sandbox_id and (want is None or m.get("mount_path") == want)]


def _volume_failed(what: str, resource: Any) -> PlatinumError:
    return PlatinumError(0, resource, f"{what} failed; delete it and try again", "volume_operation_failed")


def _volume_settled(volume: dict[str, Any]) -> bool:
    """True once a volume is ready; raises if it failed."""
    if volume.get("status") == "failed":
        raise _volume_failed(f"volume {volume.get('name') or volume.get('id')}", volume)
    return volume.get("status") == "ready"


def _mount_settled(found: List[dict[str, Any]], volume: str, sandbox_id: str) -> bool:
    """True once the mount is attached; raises if it failed or vanished."""
    if not found:
        raise PlatinumError(0, None, f"volume {volume} is no longer being mounted in {sandbox_id}", "volume_operation_failed")
    if found[0].get("status") == "failed":
        raise _volume_failed(f"mounting volume {volume} in {sandbox_id}", found[0])
    return found[0].get("status") == "attached"


def _snapshot_settled(found: Optional[dict[str, Any]], volume: str, snapshot_id: str) -> bool:
    """True once a snapshot is ready; raises if it failed or vanished."""
    if found is None:
        raise PlatinumError(0, None, f"snapshot {snapshot_id} of volume {volume} is gone", "volume_operation_failed")
    if found.get("status") == "failed":
        raise _volume_failed(f"snapshot {snapshot_id} of volume {volume}", found)
    return found.get("status") == "ready"


def _snapshot_deleted(found: Optional[dict[str, Any]], volume: str, snapshot_id: str) -> bool:
    """True once a snapshot is gone; raises if its delete failed."""
    if found is not None and found.get("status") == "failed":
        raise PlatinumError(0, found, f"snapshot {snapshot_id} of volume {volume} could not be deleted; retry",
                            "volume_snapshot_delete_failed")
    return found is None


def _check_resized(volume: dict[str, Any], size_gib: Optional[int], wait: bool) -> dict[str, Any]:
    """A resize that settled at another size was refused by the host."""
    if size_gib is None or not wait or volume.get("status") != "ready" or volume.get("size_gib") == size_gib:
        return volume
    raise PlatinumError(0, volume, f"volume {volume.get('name') or volume.get('id')} could not be resized to "
                        f"{size_gib} GiB; it is still {volume.get('size_gib')} GiB", "volume_resize_failed")


def _volume_wait_timeout(what: str, timeout: float, last: Any) -> PlatinumTimeoutError:
    return PlatinumTimeoutError(last, f"{what} did not finish within {timeout}s; it is still in progress on the server")


#: The volumes API takes a large file in parts of exactly this size (the last
#: one shorter) and small files, up to ``_BATCH_ENTRY_MAX``, in tar batches.
_BATCH_PART_BYTES = 32 * 1024 * 1024
_BATCH_ENTRY_MAX = 64 * 1024 * 1024
#: Bytes of tar (data, headers and padding) per batch; well under the
#: server's request cap.
_BATCH_TAR_BYTES = 64 * 1024 * 1024


def _tar_entry_bytes(f: "_BatchFile") -> int:
    """Bytes one file adds to a :func:`_tar_batch` archive: its header, a pax
    record for a long name, and its data padded to 512."""
    def block(n: int) -> int:
        return -(-n // 512) * 512
    name = len(f.path.encode("utf-8"))
    pax = 512 + block(name + 32) if name > 100 else 0
    return pax + 512 + block(f.size)


class _BatchFile:
    """One file of a ``upload_files`` call: bytes, or a local path read by offset."""

    def __init__(self, path: str, source: Any):
        self.path = path.lstrip("/")
        if not self.path:
            raise ValueError("upload_files: a volume path must name a file, not the volume root")
        self._bytes: Optional[bytes] = None
        self._file: Optional[str] = None
        if isinstance(source, (bytes, bytearray, memoryview)):
            self._bytes = bytes(source)
            self.size = len(self._bytes)
        elif isinstance(source, (str, os.PathLike)):
            self._file = os.fspath(source)
            self.size = os.stat(self._file).st_size
        else:
            raise ValueError(f"upload_files: {path} must be bytes or a local file path")

    def read(self, offset: int = 0, length: Optional[int] = None) -> bytes:
        n = self.size - offset if length is None else length
        if self._bytes is not None:
            return self._bytes[offset:offset + n]
        with open(cast(str, self._file), "rb") as f:
            f.seek(offset)
            data = f.read(n)
        if len(data) != n:
            raise PlatinumError(0, None, f"{self._file} changed size while it was being uploaded", "upload_source_changed")
        return data


def _batch_plan(files: Any) -> Tuple[List[List[_BatchFile]], List[_BatchFile]]:
    """Split ``upload_files`` input into tar batches of small files and a list
    of large files that go as parts."""
    items = files.items() if hasattr(files, "items") else files
    small: List[List[_BatchFile]] = [[]]
    large: List[_BatchFile] = []
    batch_bytes = 0
    for path, source in items:
        f = _BatchFile(path, source)
        if f.size > _BATCH_ENTRY_MAX:
            large.append(f)
            continue
        size = _tar_entry_bytes(f)
        if small[-1] and batch_bytes + size > _BATCH_TAR_BYTES:
            small.append([])
            batch_bytes = 0
        small[-1].append(f)
        batch_bytes += size
    return [b for b in small if b], large


def _tar_batch(batch: List[_BatchFile]) -> bytes:
    import io
    import tarfile
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for f in batch:
            info = tarfile.TarInfo(f.path)
            info.size = f.size
            info.mode = 0o644
            info.mtime = int(time.time())
            tar.addfile(info, io.BytesIO(f.read()))
    return buf.getvalue()


def _batch_parts(f: _BatchFile) -> List[Tuple[int, int, int]]:
    """(n, offset, length) of every part of a large file."""
    count = -(-f.size // _BATCH_PART_BYTES)
    return [(n, n * _BATCH_PART_BYTES, min(_BATCH_PART_BYTES, f.size - n * _BATCH_PART_BYTES)) for n in range(count)]


class PlatinumError(Exception):
    """Base class for everything the SDK raises.

    Raised directly on client-side terminal conditions (status=0 — e.g. a wait
    timeout or a terminal sandbox state); HTTP failures raise the matching
    subclass below. ``.code`` carries the API's machine-readable error code
    (e.g. ``sandbox_not_running``) — the API guarantees one on every error body.
    """

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.body = body
        self.code = code
        #: The Idempotency-Key the failed request carried (volume lifecycle
        #: calls always send one, minted by the SDK when you pass none). When
        #: the outcome is unknown (lost response, timeout, 5xx), resend the call
        #: with ``idempotency_key=err.idempotency_key`` to recover the same
        #: operation.
        self.idempotency_key: Optional[str] = None
        #: Set when a multipart upload fails. The session stays open until it
        #: expires: calling ``upload_multipart`` again (``resume="auto"``, the
        #: default, or ``resume=err.upload_id``) sends only the missing parts.
        self.upload_id: Optional[str] = None
        #: Seconds the server asked the caller to wait (``Retry-After``), on a
        #: 429 and on a 503 ``unavailable``. The SDK never waits on its own.
        self.retry_after_seconds: Optional[int] = None


class ValidationError(PlatinumError):
    """400/422 — request body or params failed validation. ``body`` carries the
    API's structured detail (zod issues)."""


class AuthenticationError(PlatinumError):
    """401 — missing/invalid/revoked API key."""


class ForbiddenError(PlatinumError):
    """403 — authenticated but not allowed (scope or role)."""


class NotFoundError(PlatinumError):
    """404 — sandbox/template/resource does not exist (or was deleted)."""


class ConflictError(PlatinumError):
    """409 — valid request, wrong state (``sandbox_not_running``, name taken,
    operation already in progress). Branch on ``.code``."""


class RateLimitError(PlatinumError):
    """429 — rate limited. The SDK never auto-retries (by contract); back off
    using ``retry_after_seconds`` when the server provided it."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = None,
                 retry_after_seconds: Optional[int] = None):
        super().__init__(status, body, message, code)
        self.retry_after_seconds = retry_after_seconds


class QuotaExceededError(PlatinumError):
    """413 ``quota_exceeded``: a volume, mount, writer or snapshot limit.
    ``limit`` is the limit that applies and ``requested`` what the request
    would have needed, when the server said."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = None):
        super().__init__(status, body, message, code)
        detail = body if isinstance(body, dict) else {}
        self.limit: Optional[int] = detail.get("limit") if isinstance(detail.get("limit"), int) else None
        self.requested: Optional[int] = detail.get("requested") if isinstance(detail.get("requested"), int) else None


class ServerError(PlatinumError):
    """5xx — the API or data plane failed; the request may or may not have
    taken effect. A 503 ``unavailable`` sets ``retry_after_seconds``."""


class PlatinumTimeoutError(PlatinumError):
    """Client-side timeout — the HTTP request hit the SDK's own deadline, or a
    wait helper (wait_running/wait_state/Template.build) expired. status == 0."""

    def __init__(self, body: Any, message: str, code: str = "client_timeout"):
        super().__init__(0, body, message, code)


class JuicefsManualRecoveryRequiredError(PlatinumError):
    """A JuiceFS host could not prove a post-side-effect outcome.

    ``operation`` is the safe public receipt. The durable control-plane fence
    remains active; callers must not submit a fresh mutation to recover it.
    """

    def __init__(self, operation: dict[str, Any]):
        super().__init__(0, operation,
                         "JuiceFS operation requires manual recovery; its lifecycle fence remains active",
                         "juicefs_manual_recovery_required")
        self.operation = operation


class AtomicReplaceUnsupportedError(PlatinumError):
    """The CONTROL PLANE cannot do an atomic replace: it has no
    ``PUT /v1/sandboxes/{id}/files/atomic`` route and answered the route itself
    with a 404.

    Deliberately not a silent downgrade. Asked for as a query flag on the
    ordinary write, an atomic replace would have been IGNORED by an older
    control plane, which would then have done the in-place write the caller was
    trying to avoid and returned 200 — and by the time anything could be
    checked, the unsafe write had already happened. A separate route cannot be
    misread that way: it is either there or it is a 404.

    Distinct from a 409 ``atomic_write_unsupported`` (:class:`ConflictError`),
    which means the control plane does support it but this sandbox's in-VM agent
    predates the guest verb — rebuild the template for that one. Here the fix is
    to upgrade the control plane, or to call ``files.write()`` and accept a
    non-atomic in-place write.
    """

    def __init__(self, status: int, body: Any, message: str):
        super().__init__(status, body, message, "atomic_replace_unsupported")


class PlatinumConnectionError(PlatinumError):
    """Transport failure — DNS, refused connection, TLS, socket reset.
    status == 0; ``__cause__`` carries the underlying httpx error."""

    def __init__(self, body: Any, message: str):
        super().__init__(0, body, message, "connection_error")


#: The volumes API answers every failure with one of these codes. A status
#: that is not in the table below (412 or 416 from a ranged or conditional
#: read) is classified by its code instead.
_VOLUME_CODE_ERRORS: Dict[str, type] = {
    "unauthenticated": AuthenticationError,
    "forbidden": ForbiddenError,
    "not_found": NotFoundError,
    "invalid_argument": ValidationError,
    "already_exists": ConflictError,
    "in_use": ConflictError,
    "busy": ConflictError,
    "quota_exceeded": QuotaExceededError,
    "unavailable": ServerError,
    "internal": ServerError,
}


def _error_from_response(method: str, path: str, status: int, body: Any,
                         retry_after_seconds: Optional[int] = None) -> PlatinumError:
    """Build the right subclass for an HTTP status, folding the API's ``code``
    and human message into str(err) so a bare log line is actionable."""
    err = _classify_error(method, path, status, body, retry_after_seconds)
    err.retry_after_seconds = retry_after_seconds
    return err


def _classify_error(method: str, path: str, status: int, body: Any,
                    retry_after_seconds: Optional[int]) -> PlatinumError:
    code = body.get("code") if isinstance(body, dict) else None
    detail = None
    if isinstance(body, dict):
        detail = body.get("error") or body.get("message")
    elif isinstance(body, str) and body:
        detail = body[:300]
    message = f"{method} {path} -> {status}"
    if code:
        message += f" [{code}]"
    if detail and isinstance(detail, str):
        message += f": {detail}"
    if status in (400, 422):
        return ValidationError(status, body, message, code)
    if status == 401:
        return AuthenticationError(status, body, message, code)
    if status == 403:
        return ForbiddenError(status, body, message, code)
    if status == 404:
        return NotFoundError(status, body, message, code)
    if status == 409:
        return ConflictError(status, body, message, code)
    if status == 413:
        return QuotaExceededError(status, body, message, code)
    if status == 429:
        return RateLimitError(status, body, message, code, retry_after_seconds)
    if status >= 500:
        return ServerError(status, body, message, code)
    by_code = _VOLUME_CODE_ERRORS.get(code) if isinstance(code, str) else None
    if by_code is not None:
        return cast(PlatinumError, by_code(status, body, message, code))
    return PlatinumError(status, body, message, code)


def _response_error(method: str, path: str, response: httpx.Response) -> PlatinumError:
    """The typed error for a response already read into memory."""
    try:
        body: Any = response.json()
    except Exception:
        body = response.text
    ra = response.headers.get("retry-after")
    return _error_from_response(method, path, response.status_code, body, int(ra) if ra and ra.isdigit() else None)


def _range_headers(offset: Optional[int], length: Optional[int], if_match: Optional[str]) -> Dict[str, str]:
    """``Range`` and ``If-Match`` for a volume file read."""
    headers: Dict[str, str] = {}
    if offset is not None or length is not None:
        start = offset or 0
        if start < 0 or (length is not None and length < 1):
            raise ValueError("offset must be >= 0 and length >= 1")
        headers["range"] = f"bytes={start}-" if length is None else f"bytes={start}-{start + length - 1}"
    if if_match:
        headers["if-match"] = if_match
    return headers


def _atomic_route_missing(route: str, cause: PlatinumError) -> AtomicReplaceUnsupportedError:
    """The 404 that means "this control plane has no atomic replace"."""
    return AtomicReplaceUnsupportedError(
        cause.status, cause.body,
        f"PUT {route} -> 404: this control plane has no atomic-replace endpoint — "
        "upgrade it, or call files.write() without atomic=True and accept an in-place write")


@dataclass
class ExecResult:
    """Result of exec/sh/run_code. stdout/stderr are ALWAYS strings — the
    in-VM agent omits empty fields on the wire and the SDK normalizes them."""

    stdout: str
    stderr: str
    exit_code: int
    error: Optional[str] = None
    # run_code only — wall time measured by the API / language that actually ran.
    duration_ms: Optional[int] = None
    lang: Optional[str] = None
    #: The deadline the API actually applied, in ms. Only sent when it differs
    #: from the one asked for; see ``MAX_EXEC_TIMEOUT_MS``.
    timeout_ms: Optional[int] = None
    #: True when ``timeout_ms`` above is a clamped-down version of what this
    #: call asked for. ``None`` whenever the request was honoured as sent.
    timeout_ms_clamped: Optional[bool] = None

    def check(self) -> "ExecResult":
        """Raise if exit_code != 0 (analogous to subprocess.check_output)."""
        if self.exit_code != 0:
            raise PlatinumError(0, self, f"exec exit_code={self.exit_code}: {self.stderr or self.error}",
                                "exec_nonzero_exit")
        return self


# ───────────────────────── client ─────────────────────────


class Platinum:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = _DEFAULT_TIMEOUT,
                 transport: Optional[httpx.BaseTransport] = None):
        """``transport`` injects an httpx transport (e.g. ``httpx.MockTransport``
        in tests) — the counterpart of the TS SDK's ``fetch`` option."""
        self.token = token or os.environ.get("PT_TOKEN")
        if not self.token:
            raise ValueError("Platinum(token=...) or PT_TOKEN env required")
        self.api_url = (api_url or os.environ.get("PT_API_URL") or "http://127.0.0.1:3000").rstrip("/")
        # No retries: httpx.Client does not retry by default, and we never wrap
        # it in a retrying transport — the no-auto-retry / no-429-retry contract.
        # follow_redirects matches fetch() in the TS SDK, so a 307/308 from the
        # API is transparent instead of surfacing as an exception.
        self._http = httpx.Client(timeout=timeout, follow_redirects=True,
                                  headers={"authorization": f"Bearer {self.token}"},
                                  transport=transport)
        self.sandboxes = _Sandboxes(self)
        self.templates = _Templates(self)
        self.workers = _Workers(self)
        self.regions = _Regions(self)
        self.health = _Health(self)
        self.webhooks = _Webhooks(self)
        self.volumes = _Volumes(self)
        self.secrets = _Secrets(self)

    def _for_origin(self, origin: Optional[str]) -> "Platinum":
        """This client, addressed at another API origin. Same token, same HTTP
        session, same timeouts; only ``api_url`` differs. Sandbox handles use it
        to pin themselves to the control plane that owns the sandbox (``api_url``
        on the sandbox object) so exec/files/processes never cross regions.
        Returns ``self`` for a missing or identical origin — every single-region
        deployment — so nothing changes there."""
        o = (origin or "").strip().rstrip("/")
        if not o or o == self.api_url:
            return self
        pinned = copy.copy(self)
        pinned.api_url = o
        return pinned

    def __enter__(self) -> "Platinum":
        return self

    def __exit__(self, *a: object) -> None:
        self._http.close()

    def close(self) -> None:
        self._http.close()

    # ──────────── low-level request (escape hatch) ────────────
    def request(self, method: str, path: str, *,
                json: Optional[dict[str, Any]] = None,
                query: Optional[Dict[str, Any]] = None,
                content: Optional[Any] = None,
                files: Optional[Dict[str, Any]] = None,
                data: Optional[Dict[str, Any]] = None,
                headers: Optional[Dict[str, str]] = None,
                raw: bool = False,
                timeout: Optional[float] = None) -> Any:
        """Issue a raw request. Returns parsed JSON, or raw ``bytes`` when
        ``raw=True``. Drops ``None``/empty query values. Redirects are followed
        (like fetch in the TS SDK); any status >= 400 raises the matching
        PlatinumError subclass, and transport failures raise
        PlatinumTimeoutError / PlatinumConnectionError."""
        kwargs: dict[str, Any] = {}
        if json is not None:
            kwargs["json"] = json
        if content is not None:
            kwargs["content"] = content
        if files is not None:
            kwargs["files"] = files
        if data is not None:
            kwargs["data"] = data
        if headers is not None:
            kwargs["headers"] = headers
        if query:
            params = {k: v for k, v in query.items() if v is not None and v != ""}
            if params:
                kwargs["params"] = params
        if timeout is not None:
            kwargs["timeout"] = timeout
        try:
            try:
                r = self._http.request(method, self.api_url + path, **kwargs)
            except httpx.TimeoutException as e:
                raise PlatinumTimeoutError(
                    None, f"{method} {path} timed out client-side ({e.__class__.__name__})") from e
            except httpx.HTTPError as e:
                raise PlatinumConnectionError(None, f"{method} {path} failed: {e}") from e
            if r.status_code >= 400:
                try:
                    body: Any = r.json()
                except Exception:
                    body = r.text
                ra = r.headers.get("retry-after")
                retry_after = int(ra) if ra and ra.isdigit() else None
                raise _error_from_response(method, path, r.status_code, body, retry_after)
        except PlatinumError as e:
            _attach_idempotency_key(e, headers)
            raise
        if raw:
            return r.content
        try:
            return r.json()
        except Exception:
            return r.text

    # Backward-compatible internal alias.
    def _req(self, method: str, path: str, json: Optional[dict[str, Any]] = None) -> Any:
        return self.request(method, path, json=json)

    def me(self) -> dict[str, Any]:
        """Identity + role of the current bearer token."""
        return cast("dict[str, Any]", self.request("GET", "/v1/me"))


class _Sandboxes:
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, *,
               template: Optional[str] = None,
               image: Optional[Union["Template", dict[str, Any]]] = None,
               type: Optional[str] = None,
               region: Optional[str] = None,
               runtime: Optional[str] = None,
               worker: Optional[str] = None,
               name: Optional[str] = None,
               cpu: Optional[int] = None,
               ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None,
               gpus: Optional[int] = None,
               env: Optional[dict[str, Any]] = None,
               env_vars: Optional[dict[str, Any]] = None,
               volumes: Optional[List[dict[str, Any]]] = None,
               ssh_keys: Optional[List[str]] = None,
               language: Optional[str] = None,
               parent_id: Optional[str] = None,
               auto_stop_minutes: Optional[int] = None,
               auto_archive_days: Optional[int] = None,
               auto_delete_days: Optional[int] = None,
               metadata: Optional[dict[str, Any]] = None,
               expose: Optional[list[dict[str, Any]]] = None,
               allow_internet_access: Optional[bool] = None,
               network: Optional[dict[str, Any]] = None,
               secrets: Optional[List[Any]] = None,
               wait_for_running: bool = False,
               wait_timeout_ms: Optional[int] = None) -> "Sandbox":
        """Create a sandbox. Pass ``template`` (pre-built name/id) or ``image``
        (a ``Template`` builder or a raw image-spec dict) — mutually exclusive.

        With ``wait_for_running=True`` the server holds the POST open until the
        sandbox is ``running`` (no client-side polling). Inline-image builds can
        run minutes — raise ``wait_timeout_ms`` accordingly (e.g. 600_000).

        Each ``expose`` entry: ``{"port": int, "public": bool=False,
        "ttl_seconds": int?}``. Max 8; the URL(s) fold into the create response.

        ``allow_internet_access=False`` is exactly ``network={"deny_out":
        [ALL_TRAFFIC]}``. Either way the policy is applied to the VM's
        interface BEFORE it boots, so a locked-down sandbox never has a route
        out — not even for the duration of its own boot. See
        :func:`serialize_network` for the ``network`` shape.

        ``secrets``: org secrets this sandbox may spend, attached before it
        boots. Max 16. A bare string is a secret id or name
        (``secrets=["search-api"]``); the object form
        (``{"secret": ..., "alias": ..., "header": ...}``) is for a second
        binding of the same secret or an explicit header. The egress the
        credential needs is DERIVED — each secret's allowed hostnames and the
        header it lands in are added to this sandbox's policy and applied to
        the interface BEFORE first boot, so the box is never up with the
        destination reachable and the credential absent. An entry that cannot
        be resolved (unknown secret, header the secret does not permit, a
        duplicate alias) fails the create outright — a sandbox that exists but
        cannot spend what it was created with is the failure this exists to
        kill. Nothing lands in the guest: no env var, no file, no placeholder.
        Read back what is attached with ``sbx.secrets.list()``.

        ``volumes``: volumes mounted before the sandbox boots, each
        ``{"volume": <id or name>, "mount_path": "/mnt/data", "read_only":
        False, "sub_path": "some/dir"}`` (the last two optional).
        """
        body: Dict[str, Any] = {}
        if template is not None:
            body["template"] = template
        if image is not None:
            body["image"] = image.to_image_spec() if isinstance(image, Template) else image
        for k, v in (
            ("type", type), ("region", region), ("runtime", runtime), ("worker", worker), ("name", name), ("cpu", cpu),
            ("ram_mb", ram_mb), ("disk_gb", disk_gb), ("gpus", gpus),
            ("env", env), ("envVars", env_vars),
            ("ssh_keys", ssh_keys), ("language", language),
            ("parent_id", parent_id),
            ("auto_stop_minutes", auto_stop_minutes),
            ("auto_archive_days", auto_archive_days),
            ("auto_delete_days", auto_delete_days),
            ("metadata", metadata), ("expose", expose),
            ("allow_internet_access", allow_internet_access),
        ):
            if v is not None:
                body[k] = v
        # Resolve the selector callables into plain JSON. A lambda would
        # serialize to nothing and the caller would get an open sandbox while
        # believing it was locked down, so this is never optional.
        if network is not None:
            body["network"] = serialize_network(network)
        # NOT folded into the kwarg loop above: that loop copies values through
        # verbatim, and an entry here needs to go through the same normalizer
        # PUT /:id/secrets uses (a str passes through, a dict is rebuilt key by
        # key) or a raw dict with a stray field would ride along into the
        # request. Handing this a bare `[]` and forgetting to add it to the
        # loop is exactly the silent-drop this whitelist exists to prevent.
        if secrets is not None:
            body["secrets"] = [_serialize_secret_attach(e) for e in secrets]
        if volumes is not None:
            body["volumes"] = [_volume_mount_spec(e) for e in volumes]

        query = None
        rpc_timeout = None
        # Passing wait_timeout_ms alone implies waiting (same rule as the TS
        # SDK, where waitTimeoutMs without waitForRunning already waited).
        if wait_for_running or wait_timeout_ms is not None:
            effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            # Keep the connection open slightly beyond the server-side hold.
            rpc_timeout = effective_wait / 1000.0 + 30.0

        r = self._c.request("POST", "/v1/sandboxes", json=body, query=query, timeout=rpc_timeout)
        # The handle talks to the control plane that OWNS the sandbox (its
        # region); the client object keeps talking to the global endpoint.
        return Sandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"), name=r.get("name"),
                       host_id=r.get("host_id"), warm=r.get("warm"), exposed=r.get("exposed") or [])

    def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}"))

    def connect(self, sandbox_id: str) -> "Sandbox":
        """Fetch an existing sandbox by id and return a hydrated handle
        (name/host_id populated; verifies existence — 404 → NotFoundError)."""
        s = self.get(sandbox_id)
        return Sandbox(self._c._for_origin(s.get("api_url")), s["id"], state=s.get("state"), name=s.get("name"),
                       host_id=s.get("hostId"))

    def list(self, *, limit: int = 50, offset: int = 0,
             state: Optional[str] = None, runtime: Optional[str] = None, worker: Optional[str] = None,
             parent_id: Optional[str] = None,
             roots_only: bool = False) -> dict[str, Any]:
        """List sandboxes (paginated). Returns ``{rows, total, has_more}``.

        ``parent_id`` narrows to that sandbox's direct children;
        ``roots_only=True`` narrows to top-level sandboxes. ``roots_only``
        wins, so passing both cannot produce a contradictory filter.
        """
        return cast("dict[str, Any]", self._c.request("GET", "/v1/sandboxes",
                               query={"paginated": "true", "limit": limit,
                                      "offset": offset, "state": state, "runtime": runtime, "worker": worker,
                                      "parent_id": "none" if roots_only else parent_id}))

    # Annotated with typing.List, not the builtin: `list` is shadowed by the
    # list() method above it in this class body, and lowercase `list[...]` here
    # resolves to that method under mypy (--strict trips on it).
    def children(self, sandbox_id: str) -> List[dict[str, Any]]:
        """The direct children of one sandbox.

        Raises ``NotFoundError`` for a sandbox you do not own, rather than
        returning an empty list.
        """
        return cast("List[dict[str, Any]]",
                    self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}/children"))

    def iter(self, *, state: Optional[str] = None, page_size: int = 100) -> Iterator[dict[str, Any]]:
        """Iterate ALL sandboxes (auto-pagination over list()):

            for s in dn.sandboxes.iter(state="running"): ...
        """
        limit = min(page_size, 200)   # server caps limit at 200
        offset = 0
        while True:
            page = self.list(limit=limit, offset=offset, state=state)
            rows = page.get("rows") or []
            for row in rows:
                yield row
            if not page.get("has_more") or not rows:
                return
            offset += len(rows)

    def delete(self, sandbox_id: str) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}")

    def rename(self, sandbox_id: str, name: Optional[str]) -> dict[str, Any]:
        """Set or clear a sandbox's display label. Pass ``None``/``""`` to clear.
        Raises PlatinumError(409) if another active sandbox uses the name."""
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}", json={"name": name}))


class _Templates:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/templates"))

    def get(self, template_id: str) -> dict[str, Any]:
        """GET /v1/templates/:id — one template incl. state/build fields
        (build internals are stripped unless you own it)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}"))

    def delete(self, template_id: str) -> None:
        """DELETE /v1/templates/:id — refuses while a build is in flight or a
        live sandbox still uses the template (409)."""
        self._c.request("DELETE", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}")


class _Webhooks:
    """Org webhooks — lifecycle events POSTed to your endpoint, HMAC-signed
    (``x-pt-signature: sha256=<hex>`` over the JSON body)."""

    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, url: str, secret: Optional[str] = None,
               events: Optional[List[str]] = None) -> dict[str, Any]:
        """POST /v1/webhooks — subscribe a URL. ``events`` defaults to ['*'];
        ``secret`` is generated when omitted and returned ONCE."""
        return cast("dict[str, Any]", self._c.request("POST", "/v1/webhooks",
                               json=_compact({"url": url, "secret": secret, "events": events})))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request(
            "GET", "/v1/webhooks", query={"limit": limit, "offset": offset}))

    def update(self, webhook_id: str, enabled: Optional[bool] = None,
               url: Optional[str] = None, events: Optional[List[str]] = None) -> dict[str, Any]:
        """PATCH /v1/webhooks/:id — pause/resume (enabled), change url or events."""
        return cast("dict[str, Any]", self._c.request("PATCH", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}",
                               json=_compact({"enabled": enabled, "url": url, "events": events})))

    def delete(self, webhook_id: str) -> None:
        self._c.request("DELETE", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}")

    def test(self, webhook_id: str) -> dict[str, Any]:
        """POST /v1/webhooks/:id/test — synthetic ping through the real
        delivery path. Poll deliveries() for the result."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/test", json={}))

    def deliveries(self, webhook_id: str, status: Optional[str] = None,
                   limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries",
                               query={"status": status, "limit": limit, "offset": offset}))

    def retry_delivery(self, webhook_id: str, delivery_id: str) -> dict[str, Any]:
        """POST — retry a failed/dead-lettered delivery now, fresh attempt budget."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries/{_resource_id_segment(delivery_id, 'delivery id')}/retry", json={}))


class _VolumeUploads:
    """Batch upload sessions (``POST /v1/volumes/{id}/uploads``).

    One session is one writer however many files it carries. Small files (up
    to 64 MiB each) go as tar batches with :meth:`entries`; a large file goes
    as 32 MiB parts with :meth:`part`, in any order and in parallel, and is
    placed by :meth:`complete` (the API's close). Nothing is replaced unless
    the session was opened with ``force=True``.
    :meth:`Platinum.volumes.upload_files` does all of this for you.
    """

    def __init__(self, client: "Platinum"):
        self._c = client

    def _path(self, volume: str, upload_id: Optional[str] = None, suffix: str = "") -> str:
        base = _volume_path(volume, "/uploads")
        return base if upload_id is None else f"{base}/{_resource_id_segment(upload_id, 'upload id')}{suffix}"

    def open(self, volume: str, *, force: bool = False) -> dict[str, Any]:
        """Open a session: ``{id, state, force, expires_at}``."""
        return cast("dict[str, Any]", self._c.request("POST", self._path(volume), json={"force": force}))

    def entries(self, volume: str, upload_id: str, tar: Any, *, content_length: Optional[int] = None,
                timeout: float = _SHARE_TIMEOUT) -> dict[str, Any]:
        """Send one tar of regular files and directories: ``{written, directories, bytes}``."""
        return cast("dict[str, Any]", self._c.request(
            "PUT", self._path(volume, upload_id, "/entries"), content=tar,
            headers=_shared_volume_upload_headers(tar, "application/x-tar", content_length), timeout=timeout))

    def part(self, volume: str, upload_id: str, path: str, n: int, size: int, data: bytes, *,
             sha256: Optional[str] = None, timeout: float = 600.0) -> dict[str, Any]:
        """Send part ``n`` (from 0) of the ``size``-byte file at ``path``: ``{sha256}``.
        Every part is exactly 32 MiB except the last. Re-sending a received part is a no-op."""
        headers = {"content-type": "application/octet-stream", "content-length": str(len(data))}
        if sha256:
            headers["x-pt-sha256"] = sha256
        return cast("dict[str, Any]", self._c.request(
            "PUT", self._path(volume, upload_id, "/parts"), query={"path": path, "n": int(n), "size": int(size)},
            content=data, headers=headers, timeout=timeout))

    def get(self, volume: str, upload_id: str) -> dict[str, Any]:
        """The session and, per large file, which parts arrived (for a resume)."""
        return cast("dict[str, Any]", self._c.request("GET", self._path(volume, upload_id)))

    def complete(self, volume: str, upload_id: str, *, timeout: float = 1800.0) -> dict[str, Any]:
        """Place every fully received large file and release the writer.
        The answer lists the placed paths in ``completed``."""
        return cast("dict[str, Any]", self._c.request("POST", self._path(volume, upload_id, "/close"), json={}, timeout=timeout))

    def abort(self, volume: str, upload_id: str) -> None:
        """Abort the session and remove what it staged. Files already placed stay."""
        self._c.request("DELETE", self._path(volume, upload_id))


class _Volumes:
    """Named, persistent volumes you can mount into sandboxes.

    A volume is addressed by its id (``vol_...``) or its name everywhere below.
    Lifecycle calls (create, resize, delete, mount, unmount, snapshots) finish
    on the server within a short inline wait, or answer with the resource in a
    transitional status. With ``wait=True`` (the default) the SDK then polls
    until the resource settles, up to ``timeout`` seconds; with ``wait=False``
    you get the transitional resource back and poll it yourself. The SDK never
    resubmits a mutation.
    """

    def __init__(self, client: "Platinum"):
        self._c = client
        self.git = _GitWorkspaces(client)
        self.uploads = _VolumeUploads(client)

    def _poll(self, what: str, fetch: Any, done: Any, timeout: float) -> Any:
        deadline = time.monotonic() + timeout
        delay = 0.25
        while True:
            last = fetch()
            if done(last):
                return last
            if time.monotonic() + delay > deadline:
                raise _volume_wait_timeout(what, timeout, last)
            time.sleep(delay)
            delay = min(delay * 2, 2.0)

    def _wait_ready(self, volume: dict[str, Any], wait: bool, timeout: float) -> dict[str, Any]:
        if not wait or _volume_settled(volume):
            return volume
        return cast("dict[str, Any]", self._poll(f"volume {volume.get('name')}", lambda: self.get(volume["id"]),
                                                 _volume_settled, timeout))

    # ── lifecycle ──
    def create(self, name: str, *, size_gib: Optional[int] = None, from_snapshot: Optional[str] = None,
               if_exists: Literal["error", "return"] = "error", wait: bool = True,
               timeout: float = 300.0) -> dict[str, Any]:
        """Create a volume: ``{id, name, status, size_gib, used_bytes, created_at}``.

        ``size_gib`` is the capacity in GiB (2**30 bytes); the organization
        default applies when omitted. ``from_snapshot`` (a ``vsnap_...`` id)
        creates the volume with that snapshot's contents. ``if_exists="return"``
        answers with the existing volume of that name instead of a
        ``ConflictError``. With ``wait`` the call returns once the volume is
        ``ready``.
        """
        created = cast("dict[str, Any]", self._c.request("POST", "/v1/volumes", json=_compact({
            "name": name, "size_gib": size_gib, "from_snapshot": from_snapshot, "if_exists": if_exists})))
        return self._wait_ready(created, wait, timeout)

    def get_or_create(self, name: str, *, size_gib: Optional[int] = None, from_snapshot: Optional[str] = None,
                      wait: bool = True, timeout: float = 300.0) -> dict[str, Any]:
        """Return the volume named ``name``, creating it if none exists. One
        request: concurrent callers all get the same volume."""
        return self.create(name, size_gib=size_gib, from_snapshot=from_snapshot, if_exists="return",
                           wait=wait, timeout=timeout)

    def limits(self) -> dict[str, Any]:
        """The effective capacity policy for this organization.

        Read this instead of hardcoding a maximum: a client-side constant
        drifts the moment an operator moves the server-side limit. Capacity is
        in GiB (2**30 bytes).
        """
        return cast("dict[str, Any]", self._c.request("GET", "/v1/volumes/limits"))

    def list(self, *, name: Optional[str] = None) -> List[dict[str, Any]]:
        """Every volume of the organization, oldest first (``name`` narrows to one)."""
        out = self._c.request("GET", "/v1/volumes", query={"name": name})
        return cast("List[dict[str, Any]]", out.get("volumes", []) if isinstance(out, dict) else out)

    def get(self, volume: str) -> dict[str, Any]:
        """One volume by id or name."""
        return cast("dict[str, Any]", self._c.request("GET", _volume_path(volume)))

    def get_by_name(self, name: str) -> dict[str, Any]:
        """One volume by name (names are case-insensitive); same as :meth:`get`."""
        return self.get(name)

    def update(self, volume: str, *, name: Optional[str] = None, size_gib: Optional[int] = None,
               wait: bool = True, timeout: float = 300.0) -> dict[str, Any]:
        """Rename and/or resize. A resize below what the volume holds is refused."""
        if name is None and size_gib is None:
            raise ValueError("update needs name, size_gib, or both")
        updated = cast("dict[str, Any]", self._c.request("PATCH", _volume_path(volume),
                                                         json=_compact({"name": name, "size_gib": size_gib})))
        return _check_resized(self._wait_ready(updated, wait, timeout), size_gib, wait)

    def rename(self, volume: str, name: str) -> dict[str, Any]:
        """Rename; the contents and mounts are untouched."""
        return self.update(volume, name=name)

    def resize(self, volume: str, size_gib: int, *, wait: bool = True, timeout: float = 300.0) -> dict[str, Any]:
        """Change the capacity (GiB, 2**30 bytes)."""
        return self.update(volume, size_gib=size_gib, wait=wait, timeout=timeout)

    def delete(self, volume: str, *, wait: bool = True, timeout: float = 300.0) -> Optional[dict[str, Any]]:
        """Delete a volume and its snapshots. Refused (``ConflictError``,
        ``in_use``) while it is mounted. Returns ``None`` once it is gone, or
        the volume in status ``deleting`` when ``wait=False`` and the server
        has not finished. When waiting, a volume whose only mounts are already
        ``detaching`` (an unmount, or a deleted sandbox, still releasing it) is
        waited out and the delete retried, instead of refused."""
        try:
            pending = _dict_or_none(self._c.request("DELETE", _volume_path(volume)))
        except ConflictError as e:
            if e.code != "in_use" or not wait:
                raise
            try:
                releasing = _only_detaching(self.mounts(volume))
            except PlatinumError:
                releasing = False
            if not releasing:
                raise e
            left = self._poll(f"unmounting volume {volume} before delete", lambda: self.mounts(volume),
                              lambda m: not _only_detaching(m), timeout)
            if left:
                raise e
            pending = _dict_or_none(self._c.request("DELETE", _volume_path(volume)))
        if pending is None or not wait:
            return pending
        ref = cast(str, pending.get("id") or volume)

        def fetch() -> Optional[dict[str, Any]]:
            try:
                return self.get(ref)
            except NotFoundError:
                return None
        self._poll(f"deleting volume {volume}", fetch, lambda v: v is None, timeout)
        return None

    # ── mounts ──
    def mounts(self, volume: str) -> List[dict[str, Any]]:
        """Where the volume is mounted: ``[{volume_id, sandbox_id, mount_path, read_only, sub_path, status}]``."""
        out = self._c.request("GET", _volume_path(volume, "/mounts"))
        return cast("List[dict[str, Any]]", out.get("mounts", []) if isinstance(out, dict) else out)

    def mount(self, volume: str, sandbox_id: str, mount_path: str, *, read_only: bool = False,
              sub_path: Optional[str] = None, wait: bool = True, timeout: float = 300.0) -> dict[str, Any]:
        """Mount into a running sandbox at ``mount_path``; ``sub_path`` mounts
        one directory of the volume instead of its root."""
        mounted = cast("dict[str, Any]", self._c.request("POST", _volume_path(volume, "/mounts"), json=_compact({
            "sandbox_id": sandbox_id, "mount_path": mount_path, "read_only": read_only, "sub_path": sub_path})))
        if not wait or mounted.get("status") == "attached":
            return mounted
        path = cast(str, mounted.get("mount_path") or mount_path)
        found = self._poll(f"mounting volume {volume} in {sandbox_id}",
                           lambda: _find_mount(self.mounts(volume), sandbox_id, path),
                           lambda f: _mount_settled(f, volume, sandbox_id), timeout)
        return cast("dict[str, Any]", found[0])

    def unmount(self, volume: str, sandbox_id: str, *, mount_path: Optional[str] = None,
                wait: bool = True, timeout: float = 300.0) -> Optional[dict[str, Any]]:
        """Unmount from a sandbox. ``mount_path`` is needed only when the
        volume is mounted at several paths there."""
        pending = _dict_or_none(self._c.request(
            "DELETE", _volume_path(volume, f"/mounts/{_resource_id_segment(sandbox_id, 'sandbox id')}"),
            query={"mount_path": mount_path}))
        if pending is None or not wait:
            return pending
        path = cast(Optional[str], pending.get("mount_path") or mount_path)
        self._poll(f"unmounting volume {volume} from {sandbox_id}",
                   lambda: _find_mount(self.mounts(volume), sandbox_id, path), lambda f: not f, timeout)
        return None

    def attachments(self, volume: str) -> List[dict[str, Any]]:
        """Same as :meth:`mounts`."""
        return self.mounts(volume)

    def attach(self, volume: str, sandbox_id: str, mount_path: str, *, read_only: bool = False,
               sub_path: Optional[str] = None, wait: bool = True, timeout: float = 300.0) -> dict[str, Any]:
        """Same as :meth:`mount`."""
        return self.mount(volume, sandbox_id, mount_path, read_only=read_only, sub_path=sub_path,
                          wait=wait, timeout=timeout)

    def detach(self, volume: str, sandbox_id: str, *, mount_path: Optional[str] = None,
               wait: bool = True, timeout: float = 300.0) -> Optional[dict[str, Any]]:
        """Same as :meth:`unmount`."""
        return self.unmount(volume, sandbox_id, mount_path=mount_path, wait=wait, timeout=timeout)

    # ── snapshots ──
    def list_snapshots(self, volume: str) -> List[dict[str, Any]]:
        """``[{id, name, volume_id, status, created_at}]``, oldest first."""
        out = self._c.request("GET", _volume_path(volume, "/snapshots"))
        return cast("List[dict[str, Any]]", out.get("snapshots", []) if isinstance(out, dict) else out)

    def _snapshot(self, volume: str, snapshot_id: str) -> Optional[dict[str, Any]]:
        return next((s for s in self.list_snapshots(volume) if s.get("id") == snapshot_id), None)

    def create_snapshot(self, volume: str, *, name: Optional[str] = None, wait: bool = True,
                        timeout: float = 300.0) -> dict[str, Any]:
        """Snapshot the volume's current contents. Restore one by creating a
        volume from it: ``create(name, from_snapshot=snapshot["id"])``."""
        snap = cast("dict[str, Any]", self._c.request("POST", _volume_path(volume, "/snapshots"),
                                                      json=_compact({"name": name})))
        if not wait or _snapshot_settled(snap, volume, snap["id"]):
            return snap
        return cast("dict[str, Any]", self._poll(
            f"snapshot {snap['id']} of volume {volume}", lambda: self._snapshot(volume, snap["id"]),
            lambda s: _snapshot_settled(s, volume, snap["id"]), timeout))

    def delete_snapshot(self, volume: str, snapshot_id: str, *, wait: bool = True,
                        timeout: float = 300.0) -> Optional[dict[str, Any]]:
        pending = _dict_or_none(self._c.request(
            "DELETE", _volume_path(volume, f"/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}")))
        if pending is None or not wait:
            return pending
        self._poll(f"deleting snapshot {snapshot_id}", lambda: self._snapshot(volume, snapshot_id),
                   lambda s: _snapshot_deleted(s, volume, snapshot_id), timeout)
        return None

    def restore_snapshot(self, volume: str, snapshot_id: str, *, name: Optional[str] = None,
                         idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Restore a snapshot through the durable-operation route. New code can
        use ``create(name, from_snapshot=snapshot_id)``, which returns the volume."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/volumes/{_volume_id(self._c, volume)}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}/restore",
            json=_compact({"name": name}), headers=_volume_idempotency_headers(idempotency_key)))

    def reconcile_usage(self, volume: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Queue a read-only logical-byte/inode reconciliation."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{_volume_id(self._c, volume)}/usage/reconcile", json={},
                               headers=_volume_idempotency_headers(idempotency_key)))

    # ── Durability: what is safe, and how you would know ──────────────────
    #
    # A barrier is a VERIFICATION, not a flush. An acknowledged close()/fsync()
    # is already accepted by the durable store, so there is nothing to drain:
    # the receipt names exactly what it covers and records whether that
    # coverage could be confirmed. It takes no lock and blocks no writer.

    def sync_status(self, volume_id: str) -> dict[str, Any]:
        """Durability status: per-attachment write state and the last receipt.

        ``state`` is ``verified`` if and ONLY if a SETTLED barrier receipt of
        the volume's CURRENT generation proves it. A healthy attachment is not
        proof, and a receipt taken before a restore replaced the contents is
        reported as superseded (``last_settled_barrier.current`` false) rather
        than as proof. ``unverifiable`` means this volume has no remote durable
        store to verify against.

        Every write state uses the same three words: ``buffered``
        (``not-observable`` — nothing in the API can see a sandbox's page
        cache), ``durable``, and ``replicated`` (``unavailable``: one region,
        one bucket, one copy, reported as a state rather than as 0 or by
        omission).
        """
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/volumes/{_volume_id(self._c, volume_id)}/sync"))

    def barrier(self, volume_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Take a durability barrier and return its receipt.

        A receipt is something you keep and quote later, so a lost response
        has to recover the SAME receipt instead of taking a second one covering
        a different instant: resend the same key. Pass ``idempotency_key`` to
        choose it yourself (store it first if a retry must survive a restart).
        Without one the SDK mints a key; the receipt returns it as
        ``idempotency_key``, and if the call fails it is on the error as
        ``err.idempotency_key``.

        A ``pending`` receipt is not a failure — poll it with
        :meth:`get_barrier`. An ``uncertain`` one means the check could not be
        completed; it is neither success nor failure, and taking another
        barrier will not turn it into either.
        """
        headers = _volume_idempotency_headers(idempotency_key)
        receipt = cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{_volume_id(self._c, volume_id)}/barriers",
                               json={}, headers=headers))
        return {**receipt, "idempotency_key": headers["idempotency-key"]}

    def get_barrier(self, volume_id: str, barrier_id: str, *, wait_ms: int = 0) -> dict[str, Any]:
        """Read one barrier receipt; the server-side wait is capped at 5 s."""
        if isinstance(wait_ms, bool) or not isinstance(wait_ms, int) or wait_ms < 0 or wait_ms > 5_000:
            raise ValueError("wait_ms must be an integer from 0 through 5000")
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/volumes/{_volume_id(self._c, volume_id)}/barriers/{_resource_id_segment(barrier_id, 'barrier id')}",
            query={"wait_ms": wait_ms}))

    def get_operation(self, operation_id: str, *, wait_ms: int = 0,
                      timeout: Optional[float] = None) -> dict[str, Any]:
        """Read one durable JuiceFS operation; server-side wait is capped at 5 s."""
        if isinstance(wait_ms, bool) or not isinstance(wait_ms, int) or wait_ms < 0 or wait_ms > 5_000:
            raise ValueError("wait_ms must be an integer from 0 through 5000")
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/volume-operations/{_resource_id_segment(operation_id, 'operation id')}",
            query={"wait_ms": wait_ms}, timeout=timeout))

    def wait_operation(self, operation_id: str, *, timeout: float = 60.0) -> dict[str, Any]:
        """Poll until a JuiceFS operation is terminal without resubmitting it."""
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0 or timeout > 3600:
            raise ValueError("timeout must be a number from 0 through 3600 seconds")
        deadline = time.monotonic() + float(timeout)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise PlatinumTimeoutError(None, f"GET /v1/volume-operations/{_resource_id_segment(operation_id, 'operation id')} did not reach a terminal state within {timeout}s")
            operation = self.get_operation(
                operation_id, wait_ms=min(5_000, max(0, int(remaining * 1000))),
                # Never let the normal SDK request timeout extend a caller's
                # bounded operation wait. Polling does not re-submit a write.
                timeout=max(0.001, remaining),
            )
            if operation.get("state") == "uncertain" and operation.get("manual_required") is True:
                raise JuicefsManualRecoveryRequiredError(operation)
            if operation.get("state") in {"succeeded", "failed", "cancelled"}:
                return operation
            delay = min(max(float(operation.get("poll_after_ms") or 500) / 1000.0, 0.025), deadline - time.monotonic())
            if delay > 0:
                time.sleep(delay)

    def upload(self, volume_id: str, path: str, content: Any, *,
               content_type: Optional[str] = None, content_length: Optional[int] = None,
               timeout: float = _SHARE_TIMEOUT, multipart: str = "auto") -> dict[str, Any]:
        """Upload bytes or a sync byte iterator without buffering it in this SDK.

        Byte payloads infer their length. Pass ``content_length`` for an
        iterator or file-like stream; it is sent before the stream is consumed
        so the control plane can admit the write safely.

        ``multipart="auto"`` (default): bytes or a real file larger than 64 MiB
        go as a resumable multipart upload on JuiceFS volumes, falling back to
        one request where multipart is unavailable. ``"never"`` / ``"always"``.
        """
        if multipart != "never" and _MultipartSource.accepts(content):
            size = _MultipartSource(content).size if isinstance(content, (bytes, bytearray, memoryview)) else os.fstat(content.fileno()).st_size
            if multipart == "always" or size > _MULTIPART_THRESHOLD:
                try:
                    return self.upload_multipart(volume_id, path, content)
                except PlatinumError as e:
                    if e.code != "multipart_upload_unavailable" or multipart == "always":
                        raise
        return cast("dict[str, Any]", self._c.request("PUT", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files",
                               query={"path": path}, content=content,
                               headers=_shared_volume_upload_headers(content, content_type, content_length),
                               timeout=timeout))

    def upload_files(self, volume_id: str, files: Any, *, force: bool = False, concurrency: int = 4,
                     checksum: bool = True, retries: int = 3, part_timeout: float = 600.0) -> dict[str, Any]:
        """Upload many files in one batch session.

        ``files`` maps a volume path to its content: bytes, or a local file
        path (``str`` or ``os.PathLike``). Files up to 64 MiB travel together
        as tar batches; larger ones go as 32 MiB parts, ``concurrency`` at a
        time, and are placed when the session closes. An existing path is an
        error (``ConflictError``, ``already_exists``) unless ``force=True``.

        Returns the closed session; ``completed`` lists the large files placed
        at close. On failure the session is aborted, and the error carries its
        id as ``upload_id``; files placed before the failure stay.
        """
        import hashlib
        from concurrent.futures import ThreadPoolExecutor

        batches, large = _batch_plan(files)
        session = self.uploads.open(volume_id, force=force)
        upload_id = cast(str, session["id"])

        def with_retry(fn: Any) -> Any:
            for attempt in range(retries + 1):
                try:
                    return fn()
                except PlatinumError as e:
                    if attempt >= retries or not _multipart_retryable(e):
                        raise
                    time.sleep(min(2 ** (attempt + 1), 15))

        def send(f: _BatchFile, n: int, offset: int, length: int) -> None:
            data = f.read(offset, length)
            digest = hashlib.sha256(data).hexdigest() if checksum else None
            with_retry(lambda: self.uploads.part(volume_id, upload_id, f.path, n, f.size, data,
                                                 sha256=digest, timeout=part_timeout))

        try:
            for batch in batches:
                self.uploads.entries(volume_id, upload_id, _tar_batch(batch))
            with ThreadPoolExecutor(max_workers=max(1, min(concurrency, 64))) as pool:
                futures = [pool.submit(send, f, n, offset, length) for f in large for n, offset, length in _batch_parts(f)]
                try:
                    for fut in futures:
                        fut.result()
                except BaseException:
                    for fut in futures:
                        fut.cancel()
                    raise
            return self.uploads.complete(volume_id, upload_id)
        except BaseException as e:
            try:
                self.uploads.abort(volume_id, upload_id)
            except PlatinumError:
                pass
            if isinstance(e, PlatinumError) and e.upload_id is None:
                e.upload_id = upload_id
            raise

    # ── resumable multipart uploads (older single-file sessions) ──
    def _uploads_path(self, volume_id: str, upload_id: Optional[str] = None) -> str:
        base = f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/uploads"
        return base if upload_id is None else f"{base}/{_resource_id_segment(upload_id, 'upload id')}"

    def create_upload(self, volume_id: str, path: str, size_bytes: int, *,
                      part_size: Optional[int] = None, sha256: Optional[str] = None) -> dict[str, Any]:
        """Open a multipart upload session. Parts are numbered from 0."""
        return cast("dict[str, Any]", self._c.request("POST", self._uploads_path(volume_id), json=_compact({
            "path": path, "size_bytes": size_bytes, "part_size": part_size, "sha256": sha256})))

    def upload_part(self, volume_id: str, upload_id: str, part_number: int, data: bytes, *,
                    sha256: Optional[str] = None, timeout: float = 600.0) -> dict[str, Any]:
        """Send one part (exactly its bytes). Re-sending a received part is a no-op."""
        headers = {"content-type": "application/octet-stream", "content-length": str(len(data))}
        if sha256:
            headers["x-pt-part-sha256"] = sha256
        return cast("dict[str, Any]", self._c.request("PUT", f"{self._uploads_path(volume_id, upload_id)}/parts/{int(part_number)}",
                                                      content=data, headers=headers, timeout=timeout))

    def get_upload(self, volume_id: str, upload_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", self._uploads_path(volume_id, upload_id)))

    def list_uploads(self, volume_id: str, *, path: Optional[str] = None, state: Optional[str] = None) -> List[Dict[str, Any]]:
        out = self._c.request("GET", self._uploads_path(volume_id), query={"path": path, "state": state})
        return cast("List[Dict[str, Any]]", out.get("uploads", []))

    def complete_upload(self, volume_id: str, upload_id: str, *, sha256: Optional[str] = None, timeout: float = 1800.0) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"{self._uploads_path(volume_id, upload_id)}/complete",
                                                      json=_compact({"sha256": sha256}), timeout=timeout))

    def abort_upload(self, volume_id: str, upload_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("DELETE", self._uploads_path(volume_id, upload_id)))

    def upload_multipart(self, volume_id: str, path: str, source: Any, *,
                         part_size: Optional[int] = None, concurrency: int = 4,
                         on_progress: Optional[Any] = None, resume: Union[str, Dict[str, str]] = "auto",
                         checksum: bool = True, sha256: Optional[str] = None, retries: int = 3,
                         part_timeout: float = 600.0) -> dict[str, Any]:
        """Resumable, parallel upload of bytes, a file path, or a real file.

        Only parts the server has not received are sent, so calling this again
        after a failure continues where it stopped (``resume="auto"`` finds an
        open upload of the same path and size; ``resume={"upload_id": ...}``
        names one; ``"never"`` starts over). Memory is bounded by
        ``concurrency * part_size``. ``on_progress(dict)`` receives
        upload_id, uploaded_bytes, total_bytes, parts_done, part_count.
        A raised PlatinumError carries ``upload_id``.
        """
        import hashlib
        import threading
        from concurrent.futures import ThreadPoolExecutor

        src = _MultipartSource(source)
        try:
            def with_retry(fn: Any) -> Any:
                for attempt in range(retries + 1):
                    try:
                        return fn()
                    except PlatinumError as e:
                        if attempt >= retries or not _multipart_retryable(e):
                            raise
                        time.sleep(min(2 ** (attempt + 1), 15))

            session: Optional[Dict[str, Any]] = None
            resumed = False
            if isinstance(resume, dict):
                session = with_retry(lambda: self.get_upload(volume_id, resume["upload_id"]))
                if session["path"] != path or int(session["size_bytes"]) != src.size:
                    raise PlatinumError(0, None, f"upload {session['upload_id']} is for {session['path']} ({session['size_bytes']} bytes), not this file", "upload_resume_mismatch")
                resumed = True
            elif resume == "auto":
                for u in with_retry(lambda: self.list_uploads(volume_id, path=path, state="active")):
                    if int(u["size_bytes"]) == src.size and (part_size is None or int(u["part_size"]) == part_size):
                        session = with_retry(lambda: self.get_upload(volume_id, u["upload_id"]))
                        resumed = True
                        break
            if session is None:
                session = self.create_upload(volume_id, path, src.size, part_size=part_size, sha256=sha256)
            s = session
            try:
                if s["state"] == "completed":
                    return _multipart_result({"upload_id": s["upload_id"], "path": s["path"], "size_bytes": s["size_bytes"],
                                              "part_count": s["part_count"], "quota_enforcement": "filesystem"}, resumed, int(s["part_count"]))
                have = set(s.get("received_parts") or [])
                todo = [n for n in range(int(s["part_count"])) if n not in have]
                state = {"bytes": sum(_multipart_part_len(s, n) for n in have), "parts": len(have)}
                lock = threading.Lock()

                def report() -> None:
                    if on_progress:
                        on_progress({"upload_id": s["upload_id"], "uploaded_bytes": state["bytes"], "total_bytes": src.size,
                                     "parts_done": state["parts"], "part_count": s["part_count"]})

                def send(n: int) -> None:
                    data = src.read(n * int(s["part_size"]), _multipart_part_len(s, n))
                    digest = hashlib.sha256(data).hexdigest() if checksum else None
                    with_retry(lambda: self.upload_part(volume_id, s["upload_id"], n, data, sha256=digest, timeout=part_timeout))
                    with lock:
                        state["bytes"] += len(data)
                        state["parts"] += 1
                        report()

                report()
                with ThreadPoolExecutor(max_workers=max(1, min(concurrency, 64))) as pool:
                    futures = [pool.submit(send, n) for n in todo]
                    try:
                        for f in futures:
                            f.result()
                    except BaseException:
                        for f in futures:
                            f.cancel()
                        raise
                done = with_retry(lambda: self.complete_upload(volume_id, s["upload_id"], sha256=sha256))
                return _multipart_result(done, resumed, int(s["part_count"]) - len(todo))
            except PlatinumError as e:
                if e.upload_id is None:
                    e.upload_id = s["upload_id"]
                raise
        finally:
            src.close()

    def read_file(self, volume_id: str, path: str, *, offset: Optional[int] = None, length: Optional[int] = None,
                  if_match: Optional[str] = None, timeout: float = _SHARE_TIMEOUT) -> bytes:
        """Read a file into memory, or ``length`` bytes from ``offset``. With
        ``if_match`` (an ETag) a file that changed since raises ``ConflictError``
        (``busy``). Use ``download_stream`` for large files."""
        return cast(bytes, self._c.request("GET", _volume_path(volume_id, "/files/content"), query={"path": path},
                                           headers=_range_headers(offset, length, if_match) or None,
                                           raw=True, timeout=timeout))

    def download(self, volume_id: str, path: str, *, timeout: float = _SHARE_TIMEOUT) -> bytes:
        """Read a whole file into memory (same as :meth:`read_file`)."""
        return self.read_file(volume_id, path, timeout=timeout)

    def download_stream(self, volume_id: str, path: str, *, chunk_size: int = 64 * 1024,
                        timeout: float = _SHARE_TIMEOUT) -> Iterator[bytes]:
        """Yield a file without buffering it in control-plane or SDK memory."""
        url_path = _volume_path(volume_id, "/files/content")
        def iterator() -> Iterator[bytes]:
            try:
                with self._c._http.stream("GET", self._c.api_url + url_path,
                                          params={"path": path}, timeout=timeout) as response:
                    if response.status_code >= 400:
                        response.read()
                        raise _response_error("GET", url_path, response)
                    yield from response.iter_bytes(chunk_size=chunk_size)
            except PlatinumError:
                raise
            except httpx.TimeoutException as e:
                raise PlatinumTimeoutError(None, "volume download timed out client-side") from e
            except httpx.HTTPError as e:
                raise PlatinumConnectionError(None, f"volume download failed: {e}") from e
        return iterator()

    def upload_archive(self, volume_id: str, path: str, content: Any, *,
                       content_length: Optional[int] = None,
                       timeout: float = _SHARE_TIMEOUT) -> dict[str, Any]:
        """JuiceFS volumes: extract a tar archive below ``path`` ("" = volume root).

        Regular files and directories only; each file lands atomically. Streams
        like ``upload``; pass ``content_length`` for an iterator or file object.
        """
        return cast("dict[str, Any]", self._c.request("PUT", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/archive",
                               query={"path": path}, content=content,
                               headers=_shared_volume_upload_headers(content, "application/x-tar", content_length),
                               timeout=timeout))

    def download_archive_stream(self, volume_id: str, path: str = "", *, chunk_size: int = 64 * 1024,
                                timeout: float = _SHARE_TIMEOUT) -> Iterator[bytes]:
        """JuiceFS volumes: yield a directory as a tar stream without buffering it.

        Symbolic links and special files are skipped (counted in the
        ``x-pt-skipped-entries`` response header).
        """
        url_path = f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/archive"
        def iterator() -> Iterator[bytes]:
            try:
                with self._c._http.stream("GET", self._c.api_url + url_path, params={"path": path}, timeout=timeout) as response:
                    if response.status_code >= 400:
                        response.read()
                        raise _response_error("GET", url_path, response)
                    yield from response.iter_bytes(chunk_size=chunk_size)
            except PlatinumError:
                raise
            except httpx.TimeoutException as e:
                raise PlatinumTimeoutError(None, "Shared Volume archive download timed out client-side") from e
            except httpx.HTTPError as e:
                raise PlatinumConnectionError(None, f"Shared Volume archive download failed: {e}") from e
        return iterator()

    def stat(self, volume_id: str, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/stat", query={"path": path}))

    def list_files(self, volume_id: str, path: Optional[str] = None, *, recursive: bool = False) -> List[dict[str, Any]]:
        """Entries of a directory (the root by default), or of the whole tree
        below it with ``recursive``: ``[{path, type, size, mtime}]``, where
        ``type`` is ``file``, ``directory``, ``symlink`` or ``other``."""
        out = self._c.request("GET", _volume_path(volume_id, "/files"),
                              query={"path": path, "recursive": "true" if recursive else None})
        return cast("List[dict[str, Any]]", out.get("entries", []) if isinstance(out, dict) else out)

    def mkdir(self, volume_id: str, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/mkdir", json={"path": path}))

    def delete_file(self, volume_id: str, path: str, *, recursive: bool = False) -> None:
        """Remove a file or directory. A non-empty directory needs
        ``recursive=True`` (otherwise ``ConflictError``, ``in_use``)."""
        self._c.request("DELETE", _volume_path(volume_id, "/files"),
                        query={"path": path, "recursive": "true" if recursive else None})

    def remove(self, volume_id: str, path: str, *, recursive: bool = False) -> None:
        """Same as :meth:`delete_file`."""
        self.delete_file(volume_id, path, recursive=recursive)

    def copy(self, volume_id: str, src_paths: Union[str, List[str]], dst: str, *, recursive: bool = False) -> None:
        """Copy one or more paths within the volume, on the host. Copying a
        directory needs ``recursive=True``."""
        sources = [src_paths] if isinstance(src_paths, str) else list(src_paths)
        self._c.request("POST", _volume_path(volume_id, "/files/copy"),
                        json={"src_paths": sources, "dst": dst, "recursive": recursive})

    def move(self, volume_id: str, source_path: str, destination_path: str) -> dict[str, Any]:
        """Move is object-store copy+delete and is not atomic across paths."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/move",
                               json={"source_path": source_path, "destination_path": destination_path}))

    def presign(self, volume_id: str, path: str, operation: Literal["download"] = "download", *, expires_in: Optional[int] = None,
                content_type: Optional[str] = None) -> dict[str, Any]:
        """Return a short-lived path-bound Shared Volume download URL.

        Upload presigns are intentionally refused by the current rollout policy because
        they bypass snapshot write barriers and direct upload quota admission.
        """
        if operation != "download":
            raise ValueError('Shared Volume upload presigns are disabled; use upload()')
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{_volume_id(self._c, volume_id)}/files/presign",
                               json=_compact({"path": path, "operation": operation, "expires_in": expires_in,
                                              "content_type": content_type})))


class _GitWorkspaces:
    """Development-gated public Git workspace contract over JuiceFS.

    No method exposes a host path, bare repository, remote URL, gitdir, or
    credential. Guests write plain project files; checkpoints, restores, and
    merges are durable host-side operations. Project usage reconciliation is a
    separate observe-only operation over the hidden canonical bare repository.
    """

    def __init__(self, client: "Platinum"):
        self._c = client

    def list_projects(self) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", self._c.request("GET", "/v1/git-projects"))

    def project_workspaces(self, project_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", self._c.request("GET", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/workspaces"))

    def project_merges(self, project_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", self._c.request("GET", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/merges"))

    def reconcile_project_usage(self, project_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/usage/reconcile", json={},
            headers=_volume_idempotency_headers(idempotency_key)))

    def delete_project(self, project_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Durably purge a project after every workspace has been deleted.

        Host receipt proof—not this request—releases the hidden bare Git
        repository quota. Reuse the supplied key if the HTTP response is lost.
        """
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}", json={},
            headers=_volume_idempotency_headers(idempotency_key)))

    def create_workspace(self, volume_id: str, project_id: str, sandbox_id: str, *,
                         branch: Optional[str] = None, base_commit: Optional[str] = None,
                         mount_path: Optional[str] = None,
                         idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/volumes/{_volume_id(self._c, volume_id)}/git/workspaces",
            json=_compact({"project_id": project_id, "sandbox_id": sandbox_id,
                           "branch": branch, "base_commit": base_commit, "mount_path": mount_path}),
            headers=_volume_idempotency_headers(idempotency_key)))

    def get_workspace(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}"))

    def status(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/status"))

    def diff(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/diff"))

    def log(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/log"))

    def branches(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/branches"))

    def list_checkpoints(self, workspace_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/checkpoints"))

    def checkpoint(self, workspace_id: str, *, expected_head: Optional[str] = None,
                   message: Optional[str] = None, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/checkpoints",
            json=_compact({"expected_head": expected_head, "message": message}),
            headers=_volume_idempotency_headers(idempotency_key)))

    def restore(self, workspace_id: str, checkpoint_id: str, *, expected_head: Optional[str] = None,
                idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/restore",
            json=_compact({"checkpoint_id": checkpoint_id, "expected_head": expected_head}),
            headers=_volume_idempotency_headers(idempotency_key)))

    def delete_workspace(self, workspace_id: str, *, retention_days: Optional[int] = None,
                         idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}",
            json=_compact({"retention_days": retention_days}),
            headers=_volume_idempotency_headers(idempotency_key)))

    def merge(self, project_id: str, source_branch: str, target_branch: str, *,
              expected_target: Optional[str] = None, message: Optional[str] = None,
              idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/merge",
            json=_compact({"source_branch": source_branch, "target_branch": target_branch,
                           "expected_target": expected_target, "message": message}),
            headers=_volume_idempotency_headers(idempotency_key)))


# ───────────────────────── org secrets ─────────────────────────
#
# A secret is an org-scoped credential the sandbox NEVER holds. There is no
# env var, no file and no placeholder inside the guest. The host's egress proxy
# writes the value into the request headers named in ``headers``, on HTTPS
# only, for the exact hostnames in ``allow``, on its way out.
#
# Two things the shapes below cannot express, so read them here:
#   * ``allow`` IS the security boundary. A sandbox can spend the credential
#     against any host on that list without limit. A host it can write to and
#     read back from is equivalent to publishing the credential.
#   * The value is never returned by any endpoint at any scope. Nothing in
#     this module can hand it back — see ``_to_secret``.


def _check_allow(allow: List[str]) -> List[str]:
    """Refuse a wildcard before it reaches the wire.

    The API refuses it too; doing it here means the error names the real
    problem at the call site. A wildcard hands the holder every subdomain,
    including ones an attacker can register or write to, which collapses the
    boundary the allowlist exists to draw.
    """
    if not isinstance(allow, (list, tuple)) or len(allow) == 0:
        raise PlatinumError(0, None, "secrets: allow must name at least one exact hostname",
                            "invalid_allow")
    for entry in allow:
        if isinstance(entry, str) and "*" in entry:
            raise PlatinumError(
                0, None,
                f"secrets: wildcard allow entry {entry!r} is not permitted — list exact hostnames",
                "wildcard_allow_forbidden")
    return list(allow)


def _resource_id_segment(value: str, label: str = "resource id") -> str:
    """Validate an opaque API id before placing it in one URL segment."""
    resource_id = str(value or "")
    if not 1 <= len(resource_id) <= 128 or re.fullmatch(r"[A-Za-z0-9_-]+", resource_id) is None:
        raise ValidationError(
            0, {"field": label},
            f"{label} must be 1-128 characters using only letters, numbers, underscore, or hyphen",
            "invalid_resource_id")
    return resource_id


def _port_segment(value: Any) -> str:
    """Validate a numeric TCP port before using it as a URL path segment."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise ValidationError(0, {"field": "port"},
                              "port must be an integer from 1 through 65535", "invalid_port")
    return str(value)


def _secret_path(secret_id: str) -> str:
    """Encode an id into one path segment. A malformed id then 404s instead of
    reaching a different route — and the scope gate refuses ``%`` outright, so
    a smuggled path can never be graded as a weaker scope than it deserves."""
    from urllib.parse import quote
    value = str(secret_id or "")
    if value in (".", ".."):
        raise ValidationError(0, {"field": "secret id"},
                              "secret id cannot be a dot path segment", "invalid_resource_id")
    return quote(value, safe="")


def _serialize_secret_attach(entry: Any) -> Any:
    """Normalize one ``secrets:`` entry into the wire shape both
    ``sandboxes.create(secrets=...)`` and ``sbx.secrets.set(...)`` send —
    mirrors the TS SDK's ``serializeSecretAttach``.

    A string passes straight through (the API reads it as a secret id or a
    name); a dict is rebuilt key by key so a stray field cannot ride along
    into the request. ``secret_id``/``name`` are accepted as aliases for
    ``secret`` — cheap to allow here since the API itself accepts all three.
    """
    if isinstance(entry, str):
        return entry
    e = entry if isinstance(entry, dict) else {}
    secret = e.get("secret")
    if secret is None:
        secret = e.get("secret_id")
    if secret is None:
        secret = e.get("name")
    out: Dict[str, Any] = {"secret": secret}
    if "alias" in e:
        out["alias"] = e["alias"]
    if "header" in e:
        out["header"] = e["header"]
    return out


# Explicit projections, mirroring the API's own rule: a raw response body is
# never handed back to the caller. If a future server (or a proxy in the
# middle) ever put a `value` in a secrets response, it would stop here rather
# than land in a caller's log line. The cost is that a genuinely new metadata
# field needs an SDK bump to become visible.
def _str(v: Any) -> str:
    return v if isinstance(v, str) else ""


def _str_or_none(v: Any) -> Optional[str]:
    return v if isinstance(v, str) else None


def _str_list(v: Any) -> List[str]:
    return [x for x in v if isinstance(x, str)] if isinstance(v, list) else []


def _to_secret(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    return {
        "id": _str(r.get("id")),
        "name": _str(r.get("name")),
        "description": _str_or_none(r.get("description")),
        "current_gen": r.get("current_gen") if isinstance(r.get("current_gen"), int) else 0,
        "allow": _str_list(r.get("allow")),
        "headers": _str_list(r.get("headers")),
        "on_echo": "redact" if r.get("on_echo") == "redact" else "block",
        "created_at": _str_or_none(r.get("created_at")),
        "created_by": _str_or_none(r.get("created_by")),
        "last_used_at": _str_or_none(r.get("last_used_at")),
    }


def _to_binding(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    # `alias` and `env_name` are one field with two spellings and the API
    # returns both. Each falls back to the other so this stays right against a
    # control plane that only sends one of them (mirrors the TS toBinding()).
    alias = _str(r.get("alias")) or _str(r.get("env_name"))
    out = {
        "id": _str(r.get("id")),
        "sandbox_id": _str(r.get("sandbox_id")),
        "secret_id": _str(r.get("secret_id")),
        "alias": alias,
        "env_name": alias,
        "header": _str_or_none(r.get("header")),
        "created_at": _str_or_none(r.get("created_at")),
        "revoked_at": _str_or_none(r.get("revoked_at")),
    }
    # Carried through, not dropped: an unbind's ``warning`` is the ONLY signal
    # that the datapath was left failing closed. Absent on a clean call, so the
    # key stays off the dict rather than becoming an empty string nobody checks.
    warning = r.get("warning")
    if isinstance(warning, str) and warning:
        out["warning"] = warning
    return out


def _to_attached_secret(raw: Any) -> dict[str, Any]:
    """One entry of ``SandboxSecrets.secrets`` — mirrors the TS
    ``toAttachedSecret``. No value, no placeholder, ever: not on this dict,
    not on the wire it came from."""
    r = raw if isinstance(raw, dict) else {}
    alias = _str(r.get("alias")) or _str(r.get("env_name"))
    state = r.get("state") if r.get("state") in ("armed", "arming") else "unavailable"
    on_echo = r.get("on_echo")
    return {
        "binding_id": _str(r.get("binding_id")),
        "secret_id": _str(r.get("secret_id")),
        "secret_name": _str_or_none(r.get("secret_name")),
        "alias": alias,
        "env_name": alias,
        "hosts": _str_list(r.get("hosts")),
        "header": _str_or_none(r.get("header")),
        "on_echo": on_echo if on_echo in ("redact", "block") else None,
        "gen": r.get("gen") if isinstance(r.get("gen"), int) else None,
        "state": state,
    }


def _to_sandbox_secrets(raw: Any) -> dict[str, Any]:
    """GET/PUT/DELETE ``/v1/sandboxes/:id/secrets`` — mirrors the TS
    ``toSandboxSecrets``. Same explicit-projection rule as ``_to_secret``:
    nothing the caller did not ask for reaches it, and a genuinely new field
    needs an SDK bump to become visible.
    """
    r = raw if isinstance(raw, dict) else {}
    eg_raw = r.get("implied_egress")
    eg: Dict[str, Any] = eg_raw if isinstance(eg_raw, dict) else {}
    rules_raw = eg.get("rules")
    rules: Dict[str, List[str]] = {}
    if isinstance(rules_raw, dict):
        for host, names in rules_raw.items():
            rules[host] = _str_list(names)
    secrets_raw = r.get("secrets")
    items = [_to_attached_secret(x) for x in secrets_raw] if isinstance(secrets_raw, list) else []
    state = r.get("state") if r.get("state") in ("armed", "arming") else "unavailable"
    out: Dict[str, Any] = {
        "sandbox_id": _str(r.get("sandbox_id")),
        "epoch": r.get("epoch") if isinstance(r.get("epoch"), int) else 0,
        "leased_epoch": r.get("leased_epoch") if isinstance(r.get("leased_epoch"), int) else 0,
        "state": state,
        "implied_egress": {
            "domains": _str_list(eg.get("domains")),
            "rules": rules,
            "proxy": eg.get("proxy") is True,
        },
        "secrets": items,
    }
    # `policy_blocked` and `warning` are carried through only when present —
    # same reasoning as the binding's `warning`: an absent key IS the clean
    # answer, and padding it to `[]`/`""` would make a caller start checking a
    # falsy value instead of a missing key.
    policy_blocked = r.get("policy_blocked")
    if isinstance(policy_blocked, list) and policy_blocked:
        out["policy_blocked"] = _str_list(policy_blocked)
    warning = r.get("warning")
    if isinstance(warning, str) and warning:
        out["warning"] = warning
    return out


def _to_secret_page(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    # `items`/`total`/`cursor` is what the API answers and what the spec
    # documents. `rows`/`next_cursor` is accepted as a legacy alias so an older
    # control plane (or a rename on either side) is not an outage.
    rows = r.get("items") if isinstance(r.get("items"), list) else r.get("rows")
    cursor = r.get("cursor") if r.get("cursor") is not None else r.get("next_cursor")
    return {
        "items": [_to_secret(x) for x in rows] if isinstance(rows, list) else [],
        "total": r.get("total") if isinstance(r.get("total"), int) else None,
        "cursor": cursor if isinstance(cursor, str) and cursor != "" else None,
    }


class _Secrets:
    """Org secrets — a credential the sandbox can spend but never holds.

    The value goes in once and is never returned by any call at any scope.
    The host's egress proxy writes it into the headers named in ``headers``,
    over HTTPS only, for the exact hostnames in ``allow``. Plain HTTP is
    refused, not passed through unarmed.

        s = dn.secrets.create("search-api", os.environ["SEARCH_API_KEY"],
                              allow=["api.example.com"], headers=["authorization"])
        dn.secrets.bind(sandbox_id=sbx.id, secret=s["name"], env_name="SEARCH_API")

    ``allow`` IS the security boundary: a sandbox can spend the credential
    against any host on that list, so only list hosts that consume it.

    Scopes: ``secrets:read`` on the reads, ``secrets:write`` on create/rotate/
    delete, ``secrets:use`` on bind/unbind. Editing ``allow``/``headers``/
    ``on_echo`` needs write AND use — widening an allowlist is disclosure.
    """

    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, name: str, value: str, *, allow: List[str], headers: List[str],
               description: Optional[str] = None,
               on_echo: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/secrets — store a credential. Returns metadata, never the value.

        ``allow`` is EXACT hostnames (no wildcards) and ``headers`` is the
        request headers the proxy may write the value into. Both are required
        and non-empty: a secret with no destination, or nowhere to land, can
        never be spent.
        """
        body: Dict[str, Any] = {"name": name, "value": value,
                                "allow": _check_allow(allow), "headers": headers}
        if description is not None:
            body["description"] = description
        if on_echo is not None:
            body["on_echo"] = on_echo
        return _to_secret(self._c.request("POST", "/v1/secrets", json=body))

    def list(self, *, limit: Optional[int] = None,
             cursor: Optional[str] = None) -> dict[str, Any]:
        """GET /v1/secrets — one cursor page ``{items, total, cursor}``. Pass the
        returned ``cursor`` back for the next page; ``None`` is the last page."""
        return _to_secret_page(self._c.request("GET", "/v1/secrets",
                                               query={"limit": limit, "cursor": cursor}))

    def get(self, secret_id: str) -> dict[str, Any]:
        """GET /v1/secrets/:id — metadata plus this secret's live bindings."""
        raw = self._c.request("GET", f"/v1/secrets/{_secret_path(secret_id)}")
        out = _to_secret(raw)
        bindings = (raw or {}).get("bindings") if isinstance(raw, dict) else None
        out["bindings"] = [_to_binding(b) for b in bindings] if isinstance(bindings, list) else []
        return out

    def update(self, secret_id: str, *, name: Optional[str] = None,
               description: Optional[str] = None,
               allow: Optional[List[str]] = None, headers: Optional[List[str]] = None,
               on_echo: Optional[str] = None) -> dict[str, Any]:
        """PATCH /v1/secrets/:id — rename, edit the description, or change the
        routing decision.

        ``name``/``description`` are plain metadata. Editing ``allow``/
        ``headers``/``on_echo`` reseals the value at a new generation and needs
        ``secrets:use`` on top of ``secrets:write``.
        """
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if description is not None:
            body["description"] = description
        if allow is not None:
            body["allow"] = _check_allow(allow)
        if headers is not None:
            body["headers"] = headers
        if on_echo is not None:
            body["on_echo"] = on_echo
        return _to_secret(self._c.request("PATCH", f"/v1/secrets/{_secret_path(secret_id)}", json=body))

    def rotate(self, secret_id: str, value: str) -> dict[str, Any]:
        """POST /v1/secrets/:id/versions — store a new value at gen+1. Bindings
        and their placeholders are untouched, so every bound sandbox picks the
        new value up without being recreated."""
        return _to_secret(self._c.request(
            "POST", f"/v1/secrets/{_secret_path(secret_id)}/versions", json={"value": value}))

    def delete(self, secret_id: str) -> dict[str, Any]:
        """DELETE /v1/secrets/:id — revoke every binding and erase the ciphertext."""
        r = self._c.request("DELETE", f"/v1/secrets/{_secret_path(secret_id)}")
        r = r if isinstance(r, dict) else {}
        return {"id": _str(r.get("id")) or secret_id, "name": _str(r.get("name")),
                "deleted": r.get("deleted") is not False,
                "value_erased": r.get("value_erased") is True}

    def bind(self, sandbox_id: str, secret: str, env_name: Optional[str] = None, *,
             alias: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/secrets/bindings — let one sandbox spend one secret.
        ``secret`` is the secret's id or its name. Needs ``secrets:use``.

        Give exactly one of ``env_name`` (positional, the original spelling)
        or ``alias`` (keyword) — they are the same field. BOTH spellings are
        sent on the wire, always equal, so this one body is understood by a
        control plane that knows ``alias`` and by one that only knows
        ``env_name``.
        """
        if alias is not None and env_name is not None and alias != env_name:
            # Two spellings that DISAGREE is a mistake with two intentions in
            # it, and honoring one silently attaches the credential under a
            # key the caller will then fail to find. Refused the same way the
            # API refuses it.
            raise PlatinumError(
                0, None,
                "secrets.bind: alias and env_name are the same field and were given different "
                "values — send one of them", "alias_conflict")
        resolved = alias if alias is not None else env_name
        if resolved is None or resolved == "":
            raise PlatinumError(
                0, None,
                'secrets.bind: give an alias — the key this binding is addressed by (e.g. alias="search-api")',
                "alias_required")
        return _to_binding(self._c.request("POST", "/v1/secrets/bindings", json={
            "sandbox_id": sandbox_id, "secret": secret, "alias": resolved, "env_name": resolved}))

    def unbind(self, binding_id: str) -> dict[str, Any]:
        """DELETE /v1/secrets/bindings/:id — revoke one binding. The host
        zeroizes the credential on its next lease.

        CHECK ``["warning"]`` ON THE RESULT. It is present when the revoke
        landed but the host rejected the re-pushed egress policy: the sandbox's
        requests to the allowed hostname then fail closed until the policy is
        re-applied. A binding dict carrying ``warning`` was NOT a clean unbind.
        """
        return _to_binding(self._c.request(
            "DELETE", f"/v1/secrets/bindings/{_secret_path(binding_id)}"))


class _Regions:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        """Regions with at least one ready host."""
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/regions"))


class _Health:
    def __init__(self, client: "Platinum"):
        self._c = client

    def check(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", "/health"))


# ───────────────────────── sandbox handle ─────────────────────────


class Sandbox:
    def __init__(self, client: Platinum, sandbox_id: str, *,
                 state: Optional[str] = None, name: Optional[str] = None,
                 host_id: Optional[str] = None, warm: Optional[bool] = None,
                 exposed: Optional[list[dict[str, Any]]] = None):
        self._c = client
        self.id = sandbox_id
        # True if create() returned a warm-pool VM (claim, not fresh spawn).
        self.warm = bool(warm)
        self.name = name
        self.host_id = host_id
        # Ports pre-exposed via the inline `expose:` field on create — list of
        # {port, url, token?, public}. Empty when the spawn wasn't expose-on-create.
        self.exposed: list[dict[str, Any]] = exposed or []
        self.files = _SandboxFiles(self)
        self.secrets = _SandboxSecrets(self)
        # Managed processes — the only way to run something that outlives the
        # call that started it. `exec` SIGKILLs its process group on return.
        self.process = _SandboxProcesses(self)
        # virtio-fs share DISABLED 2026-07-15 — `sbx.share` removed from the SDK
        # surface: nothing uses /mnt/pt-share (clients use exec + the files API),
        # it caused repeated boot/resume incidents, so the platform no longer
        # attaches it and the API doesn't register the /share/* routes. The
        # _SandboxShare class is kept below; restore this line to re-enable.
        # self.share = _SandboxShare(self)

    def exposed_url(self, port: int) -> Optional[str]:
        """URL of an exposed port — from the inline expose at create or a later
        .expose() call — or None if that port isn't exposed."""
        for e in self.exposed:
            if e.get("port") == port:
                return cast("Optional[str]", e.get("url"))
        return None

    # ── lifecycle ──
    def refresh(self) -> dict[str, Any]:
        s = self._c.sandboxes.get(self.id)
        self.host_id = s.get("hostId", self.host_id)
        self.name = s.get("name")
        return s

    def wait_running(self, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        """Block until the sandbox reaches state='running'."""
        return self.wait_state("running", timeout=timeout, interval=interval)

    def wait_state(self, target: str, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        """Block until the sandbox reaches ``target`` (e.g. 'stopped' after
        .stop()/.pause()). Raises PlatinumError on a terminal failure state and
        PlatinumTimeoutError on deadline. Always polls at least once."""
        deadline = time.time() + timeout
        while True:
            last = self.refresh()
            st = last.get("state")
            # Volumes are mounted just after the sandbox starts; ``running``
            # means usable, so a mount still attaching keeps the wait going.
            if st == target and not (target == "running" and _volume_mount_pending(last)):
                return last
            if (st or "").startswith("failed") or st in ("lost", "deleted"):
                raise PlatinumError(0, last, f"sandbox {_resource_id_segment(self.id, 'sandbox id')} terminal: {st}", "terminal_state")
            if time.time() + interval >= deadline:
                break
            time.sleep(interval)
        raise PlatinumTimeoutError(last, f"timeout waiting for {target} ({last.get('state')})")

    def delete(self) -> None:
        self._c.sandboxes.delete(self.id)

    def pause(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/pause", json={})

    def resume(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resume", json={})

    def fork(self, volumes: Optional[Literal["reattach", "omit"]] = None) -> dict[str, Any]:
        """Fork this sandbox. ``volumes="reattach"`` (the default) mounts the
        same volumes in the fork; ``"omit"`` starts it without them."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/fork",
                                                      json=_compact({"volumes": _volume_reattach(volumes)})))

    def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                 clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Take a DISK snapshot. ``name`` is accepted for compatibility but
        currently ignored by the API. The scrub flags wipe secrets before the
        disk image is taken (useful for snapshots that will be shared).

        Snapshots capture disk state only. RAM and running processes are NOT
        captured, so clone()/restore() cold-boot the snapshot disk and tmpfs
        paths like /tmp come back empty. Memory state is preserved only across
        stop()/start() (and their pause()/resume() aliases).

        Even on that memory-preserving path, a nested hypervisor running inside
        the sandbox (qemu/KVM, an Android emulator) must be cold-restarted
        after a resume: its guest CPU state is not part of what gets restored,
        and process-bound transports such as ADB will not recover on their own.

        A slow snapshot returns 202 with state='in_progress' — poll
        list_snapshots() for the row."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshot",
                               json=_compact({"name": name, "scrub_env": scrub_env,
                                              "clear_tmp": clear_tmp,
                                              "clear_ssh_keys": clear_ssh_keys})))

    def archive(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/archive", json={})

    def rename(self, name: Optional[str]) -> dict[str, Any]:
        """Set or clear this sandbox's display label. Raises PlatinumError(409)
        if another active sandbox already uses the name."""
        s = self._c.sandboxes.rename(self.id, name)
        self.name = s.get("name")
        return s

    def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/backup", json={}))

    def kill(self) -> None:
        """Alias of delete() — the name most sandbox users reach for first."""
        self.delete()

    def stop(self, wait_for_stopped: bool = False,
             wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/stop — stop the VM, keep identity + disk (restart later
        with .start()). ``wait_for_stopped`` holds the response server-side
        until the host confirms (no client polling; server caps at 60s)."""
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/stop", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    def start(self, wait_for_running: bool = False,
              wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/start — start a stopped/archived sandbox (also retries a
        transiently failed resume). Same wait semantics as .stop()."""
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox
        and cold-boot it at the new size. Disk survives; in-memory state does
        not. disk_gb can only grow."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resize",
                               json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    def clone(self, snapshot_id: Optional[str] = None,
              volumes: Optional[Literal["reattach", "omit"]] = None) -> dict[str, Any]:
        """POST /:id/clone — boot a NEW sandbox from one of this sandbox's
        snapshots (latest when omitted). The source keeps running.
        ``volumes`` as in :meth:`fork`."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/clone",
                               json=_compact({"snapshot_id": snapshot_id, "volumes": _volume_reattach(volumes)})))

    def list_snapshots(self) -> list[dict[str, Any]]:
        """GET /:id/snapshots — snapshots taken of this sandbox (newest first)."""
        return cast("list[dict[str, Any]]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots"))

    def delete_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        """DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}"))

    def restore(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/restore — roll THIS sandbox back to a snapshot (latest
        when omitted). Returns state='resuming'; wait_running() to block."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore",
                               json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    def restore_from_backup(self) -> dict[str, Any]:
        """POST /:id/restore-from-backup — rebuild this sandbox from its
        off-host backup (409 when no backup exists)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore-from-backup", json={}))

    # ── exec / run-code ──
    def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000) -> ExecResult:
        """Run a command. Pass argv (``["ls","-la"]``, direct execve) or a
        plain string (``"echo hi && ls"``, wrapped in sh -c by the API)."""
        # Sent as asked. A ``timeout_ms`` above MAX_EXEC_TIMEOUT_MS is clamped
        # by the API, which says so on the response — refusing it here would
        # break callers whose commands finish well inside the budget anyway.
        #
        # Client deadline sits comfortably above the server's own guest timeout
        # + queued-path hold so the server always answers first.
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/exec",
                            json={"cmd": cmd, "timeout_ms": timeout_ms},
                            timeout=timeout_ms / 1000.0 + 10.0)
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))

    def sh(self, script: str, timeout_ms: int = 30_000) -> ExecResult:
        return self.exec(["sh", "-c", script], timeout_ms=timeout_ms)

    def run_code(self, code: str, lang: Optional[str] = None, timeout_ms: int = 30_000) -> ExecResult:
        """Run a snippet. When ``lang`` is omitted the sandbox's create-time
        ``language`` applies (server default: python)."""
        body: Dict[str, Any] = {"code": code, "timeout_ms": timeout_ms}
        if lang is not None:
            body["lang"] = lang
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/run-code",
                            json=body, timeout=timeout_ms / 1000.0 + 10.0)
        return ExecResult(stdout=r.get("stdout", ""), stderr=r.get("stderr", ""),
                          exit_code=r.get("exit_code", 0), error=r.get("error"),
                          duration_ms=r.get("duration_ms"), lang=r.get("lang"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))

    # ── networking ──
    def expose(self, port: int, public: Optional[bool] = None,
               ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/expose — publish a port through the edge proxy. Default is
        a private HMAC-token URL; ``public=True`` skips the token.
        ``ttl_seconds`` bounds how long the signed URL stays valid."""
        res = cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose",
                               json=_compact({"port": port, "public": public,
                                              "ttl_seconds": ttl_seconds})))
        # keep the local cache (and exposed_url()) in sync with this post-create expose
        entry: dict[str, Any] = {"port": port, "url": res.get("url"),
                                 "token": res.get("token"), "public": res.get("token") is None}
        self.exposed = [e for e in self.exposed if e.get("port") != port] + [entry]
        return res

    def unexpose(self, port: int) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/{_port_segment(port)}")
        self.exposed = [e for e in self.exposed if e.get("port") != port]

    def revoke_expose_token(self, token: str, reason: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/expose/revoke — kill ONE leaked preview token without
        tearing down the port (other clients' tokens keep working)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/revoke",
                               json=_compact({"token": token, "reason": reason})))

    def set_egress_policy(self, mode: str, cidrs: List[str]) -> dict[str, Any]:
        """POST /:id/egress-policy — outbound network policy (nftables on the
        host). ``mode`` names the LIST's role, not the default verdict:
        'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
        'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
        Kill all egress: mode='deny', cidrs=[] (or mode='allow', ['0.0.0.0/0'])."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/egress-policy",
                               json={"mode": mode, "cidrs": cidrs}))

    def update_network(self, network: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """POST /:id/network — replace this sandbox's egress policy in place,
        no restart.

        REPLACE, not merge: the argument is the complete new policy and
        ``update_network({})`` clears every rule. Merging would make "lock this
        down" depend on whatever was set before, which is the wrong default for
        a security control.

            sbx.update_network({"allow_internet_access": False})
            sbx.update_network({
                "deny_out": lambda ctx: [ctx.all_traffic],
                "allow_out": ["api.example.com"],
            })
        """
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network", json=serialize_network(network or {})))

    def get_network(self) -> dict[str, Any]:
        """GET /:id/network — the policy currently in force."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network"))

    def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        """POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    def metrics(self) -> dict[str, Any]:
        """GET /:id/metrics — allocated resources + live cpu/mem/disk
        utilisation (live values are None until the first heartbeat sample,
        ~30s after start)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/metrics"))

    def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        """GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours,
        cost) plus live utilisation; ``since_ms`` bounds the window."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/usage",
                               query={"since_ms": since_ms}))

    def __repr__(self) -> str:
        return f"<Sandbox id={self.id}>"


class _SandboxFiles:
    """vsock file ops — small reads/writes anywhere in the guest FS."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                               query={"path": path}, raw=True, timeout=timeout))

    def write(self, path: str, body: _Bytes, timeout: Optional[float] = None,
              *, atomic: bool = False) -> None:
        """PUT /:id/files — write ``body`` to ``path``.

        ``atomic=True`` goes to a DIFFERENT endpoint
        (``PUT /:id/files/atomic``), where the guest streams the bytes into a
        sibling temp file, fsyncs it and renames it over the destination, so a
        concurrent reader — another sandbox on the same shared volume, possibly
        on another host — sees the whole old file or the whole new one and never
        the zero-length window a plain write opens.

        The separate endpoint IS the guarantee: a query flag would be ignored by
        a control plane that predates it, which would then do the in-place write
        and answer 200, and no later check could undo it. A missing route is a
        404, raised here as :class:`AtomicReplaceUnsupportedError`. A control
        plane that HAS the route but a sandbox whose in-VM agent predates the
        guest verb raises :class:`ConflictError` with code
        ``atomic_write_unsupported``.

        It is not the default because it swaps the inode: a symlink at ``path``
        becomes a regular file, hard links keep the old bytes, and the old
        file's ownership and mode are not inherited.
        """
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files"
        if atomic:
            route += "/atomic"
        try:
            self._c.request("PUT", route, query={"path": path}, content=body, timeout=timeout)
        except NotFoundError as e:
            # The route itself is missing -> an older control plane. A genuinely
            # missing sandbox is also a 404, but carries ``sandbox_not_found``
            # and keeps its NotFoundError. Neither may read as a success.
            if atomic and e.code != "sandbox_not_found":
                raise _atomic_route_missing(route, e) from e
            raise

    def replace_file(self, path: str, body: _Bytes, timeout: Optional[float] = None) -> None:
        """``write(path, body, atomic=True)``, named for what it guarantees.

        Not to be confused with :meth:`replace`, which is an in-place ``sed -E``
        find/replace across many files.
        """
        self.write(path, body, timeout=timeout, atomic=True)

    def delete(self, path: str, recurse: bool = False) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                        query={"path": path, "recurse": "true" if recurse else None})

    def exists(self, path: str) -> bool:
        """stat() that answers False instead of raising NotFoundError."""
        try:
            self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/stat", query={"path": path})
            return True
        except PlatinumError as e:
            if e.status == 404:
                return False
            raise

    def find(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/find — filenames under ``path`` matching a glob
        (whatever ``find -name`` accepts). Returns matched paths."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/find",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("matches") or [])

    def grep(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/grep — recursive content search. Returns one
        ``file:line:content`` string per match."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/grep",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("lines") or [])

    def replace(self, path: str, find: str, replace: str, glob: str = "*") -> dict[str, Any]:
        """POST /:id/files/replace — in-place ``sed -E`` find/replace across
        files under ``path`` (``glob`` restricts which files)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/replace",
                               json={"path": path, "find": find, "replace": replace, "glob": glob}))

    def watch(self, path: str, interval_ms: Optional[int] = None,
              max_seconds: int = 300) -> Iterator[dict[str, Any]]:
        """Generator of file-change events under ``path``. Yields dicts:
        ``{"event": "ready"|"heartbeat", "data": str}`` and
        ``{"event": "change", "data": {"ts", "type", "path"}}``. Ends after
        ``max_seconds`` (server-side); break out of the loop to stop early.

            for ev in sbx.files.watch("/workspace", max_seconds=60):
                if ev["event"] == "change":
                    print(ev["data"]["path"])
        """
        params: Dict[str, Any] = {"path": path, "max_seconds": max_seconds}
        if interval_ms is not None:
            params["interval_ms"] = interval_ms
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/watch"
        try:
            with self._c._http.stream("GET", self._c.api_url + route, params=params,
                                      timeout=max_seconds + 30.0) as r:
                if r.status_code >= 400:
                    r.read()
                    try:
                        body: Any = r.json()
                    except Exception:
                        body = r.text
                    raise _error_from_response("GET", route, r.status_code, body)
                event, data_lines = "message", []  # type: str, List[str]
                for line in r.iter_lines():
                    if line == "":
                        data = "\n".join(data_lines)
                        if event == "error":
                            raise PlatinumError(0, data, f"files.watch: {data}", "watch_error")
                        if event == "change":
                            try:
                                yield {"event": "change", "data": _json.loads(data)}
                            except ValueError:
                                pass
                        elif event in ("ready", "heartbeat"):
                            yield {"event": event, "data": data}
                        event, data_lines = "message", []
                    elif line.startswith("event:"):
                        event = line[6:].strip()
                    elif line.startswith("data:"):
                        data_lines.append(line[5:].strip())
        except httpx.TimeoutException as e:
            raise PlatinumTimeoutError(None, f"GET {route} timed out client-side") from e
        except httpx.HTTPError as e:
            raise PlatinumConnectionError(None, f"GET {route} failed: {e}") from e

    def list(self, path: str) -> list[dict[str, Any]]:
        # API returns {ok, entries?}; unwrap to the entries list (or []).
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/list", query={"path": path})
        if isinstance(r, dict) and r.get("ok") is False:
            raise PlatinumError(0, r, r.get("error") or f"files.list {path} failed")
        return cast("list[dict[str, Any]]", (r or {}).get("entries") or [])

    def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/stat", query={"path": path}))

    def mkdir(self, path: str) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/mkdir", query={"path": path})


# ───────────────────────── managed processes ─────────────────────────
#
# ``exec`` SIGKILLs its process group the instant the RPC returns, so a dev
# server started that way is dead before the reply lands, and the usual dodge
# (``setsid nohup … &``) only trades that for output nobody can read and an exit
# code nobody can collect. A MANAGED process is owned by the in-VM agent's
# registry rather than by the socket that started it: start returns in
# milliseconds, the process keeps running, its output accumulates in a bounded
# ring buffer, and every read is addressed by ABSOLUTE byte offset — which is
# what makes a dropped connection recoverable instead of a hole in the log.
#
# Wire contract: docs/internal/guest-proc-protocol.md. Everything here is a thin
# typed wrapper over one REST route; the guest owns the semantics.


@dataclass
class ProcessLogs:
    """One offset-addressed read of a managed process's output.

    ``stdout``/``stderr`` are ``str`` under the default ``encoding="utf8"`` and
    ``bytes`` under ``encoding="base64"`` — the SDK decodes the transport base64
    for you, so binary output (a tarball, a UTF-16 file, a PTY control stream)
    survives byte-for-byte instead of being mangled into U+FFFD. That mangling
    is exactly what the legacy ``exec`` path does, and why this option exists.

    The WIRE is base64 either way (see ``_PROC_WIRE_ENCODING``): asking the API
    for text hands the UTF-8 decode to the control plane, which does it per
    read over a window it cut at 64 KiB — and a character straddling that cut
    comes back as two U+FFFD that no client can undo. Decoding here means the
    SDK is never the layer that mangled it, and ``encoding="base64"`` plus the
    returned offsets lets a caller stitch a cut character back together.

    ``stdout_offset``/``stderr_offset`` are the absolute byte counts to hand
    back on the next call to continue at precisely the next byte.

    ``*_dropped`` IS A HOLE, not a statistic: non-zero means the guest's ring
    buffer evicted that many bytes before this read reached them, so the data
    below starts at ``offset + dropped``. Surface it rather than concatenating
    across the gap — a log that silently omits a window never existed.
    """

    stdout: Union[str, bytes]
    stderr: Union[str, bytes]
    stdout_offset: int
    stderr_offset: int
    stdout_dropped: int
    stderr_dropped: int
    running: bool
    # True only after the process exited and both output pumps reached EOF.
    drained: Optional[bool] = None
    exit_code: Optional[int] = None
    # WHICH signal killed the process — the wire's ``signal``, renamed here
    # because ``Process.signal()`` is the method that SENDS one and this is the
    # one that came back. None unless the process was signal-terminated: see
    # _exit_signal for why absent and 0 are the same answer, and why
    # ``exit_signal is not None`` is the only way to tell a SIGTERM apart from a
    # program that deliberately called ``exit(143)``.
    exit_signal: Optional[int] = None
    encoding: str = "utf8"
    # The PROCESS hit its own deadline and was killed. Distinct from a wait that
    # timed out (``Process.wait``), which says nothing about the process.
    timed_out: Optional[bool] = None


@dataclass
class ProcessEvent:
    """One frame from :meth:`Process.stream`.

    ``type`` is ``stdout`` | ``stderr`` | ``exit`` | ``reconnect``. For the two
    output types, ``data`` carries the chunk (``str``, or ``bytes`` when the
    stream was opened with ``encoding="base64"``), ``offset`` is the absolute
    offset of the byte AFTER it — hand it to ``logs(stdout_offset=…)`` to resume
    with no gap and no duplicate — and ``dropped`` is non-zero when the ring
    buffer evicted bytes before this chunk, i.e. the chunk does NOT continue the
    previous one.

    ``exit`` is the ONLY terminal event: the process finished and its buffers
    were drained, and the iterator returns after it.

    ``reconnect`` is the SDK announcing that it lost the connection (or that the
    server hit its per-connection duration cap, ``reason="max_duration"``) and
    is resuming from ``stdout_offset``/``stderr_offset``. No byte is lost or
    repeated across it — the resume asks for exactly the next byte — and it is
    surfaced rather than silent because an invisible reconnect makes a hole in a
    log indistinguishable from a quiet process. ``attempt`` is 0 for a
    continuation that cost no retry budget (the duration cap) and 1, 2, 3… for
    consecutive genuine failures.

    On an ``exit`` frame, ``exit_signal`` is the signal that killed the process
    and is set ONLY for a signal death. It is what lets a tail report "SIGTERM"
    instead of "143" — and, more to the point, tell that death apart from a
    program that deliberately called ``exit(143)``, which reports the identical
    ``exit_code``. (The API's ``exit`` frame does not carry it yet, so a stream
    that ends is still one ``refresh()`` away from knowing how — the field is
    read here so that stops being true without an SDK release.)

    The server's own ``end`` frame never reaches the caller: it means "this
    CONNECTION is over", not "this process is over", and treating it as terminal
    is what used to stop a tail dead every 30 minutes.
    """

    type: str
    data: Union[str, bytes] = ""
    encoding: str = "utf8"
    offset: int = 0
    dropped: int = 0
    exit_code: Optional[int] = None
    #: ``exit`` only: WHICH signal ended it, None when nothing did — see
    #: _exit_signal for why absent and 0 are one answer.
    exit_signal: Optional[int] = None
    timed_out: Optional[bool] = None
    reason: Optional[str] = None
    stdout_offset: Optional[int] = None
    stderr_offset: Optional[int] = None
    #: ``reconnect`` only: consecutive failed resumes so far (0 = a continuation).
    attempt: int = 0


def _proc_start_body(cmd: Union[str, List[str]], cwd: Optional[str],
                     env: Optional[Dict[str, str]], pty: Optional[bool],
                     cols: Optional[int], rows: Optional[int],
                     timeout_ms: Optional[int]) -> Dict[str, Any]:
    """Body for POST /processes, with every unset option ABSENT.

    _compact rather than a dict literal on purpose: the API validates these with
    schemas that reject an explicit null, and this SDK has shipped that bug
    before (a None serialized into the body 400'd the whole call). An omitted
    key also leaves the guest's own documented default in charge — cwd ``/``,
    group-signalling on, no timeout — instead of the SDK quietly re-declaring
    it here and drifting from the guest on the next protocol revision.
    """
    return _compact({"cmd": cmd, "cwd": cwd, "env": env, "pty": pty,
                     "cols": cols, "rows": rows, "timeout_ms": timeout_ms})


def _proc_stdin_body(data: _Bytes, close: bool) -> Dict[str, Any]:
    """Body for POST /processes/:handle/stdin.

    ``str`` goes as text and ``bytes`` as base64, because stdin is text 99% of
    the time and base64ing ``"yes\\n"`` is a papercut — while the other 1% (a
    tarball piped in, a ^C in a PTY) is not valid UTF-8 and would be corrupted
    by the text path. The caller's Python type picks the right one, so neither
    case needs a flag.
    """
    if isinstance(data, (bytes, bytearray)):
        return {"data": base64.b64encode(bytes(data)).decode(), "encoding": "base64",
                "close": close}
    return {"data": data, "encoding": "utf8", "close": close}


def _decode_proc_payload(data: Any, encoding: str) -> Union[str, bytes]:
    """base64 → exact bytes; anything else stays the string the API sent."""
    if not isinstance(data, str):
        return ""
    if encoding == "base64":
        return base64.b64decode(data)
    return data


# What ``logs()`` and ``stream()`` ask the API for, ALWAYS — regardless of what
# the caller asked to be handed back.
#
# The alternative (``encoding=utf8``) makes the control plane run
# ``Buffer.toString('utf8')`` over whatever it happens to hold at that instant:
# one 100ms stream poll, or one 64 KiB ``/logs`` window. A multi-byte character
# whose bytes straddle that boundary is decoded in halves and arrives as TWO
# U+FFFD — the bytes are gone by the time the JSON is written, so no amount of
# care on this side can put the character back. Every non-ASCII log (a Chinese
# build log, an emoji in a test runner's output, a box-drawing progress bar)
# hits it eventually, and it looks like a random corruption rather than a
# boundary bug.
#
# Base64 moves the decode to this side of the wire, where the bytes are exact
# and an incremental decoder can HOLD a split character's leading bytes until
# the chunk that completes it arrives. The user-facing default is still ``str``;
# only the transport changed.
_PROC_WIRE_ENCODING = "base64"


def _proc_text(data: Union[str, bytes]) -> str:
    """Whole-payload UTF-8 decode for a one-shot read (``logs()``).

    ``errors="replace"`` because process output is arbitrary: a genuinely
    invalid byte has no character to become. A character cut by the read's own
    ``limit`` lands on the same path — there is no "next chunk" in a one-shot
    read to complete it — which is why ``logs(encoding="base64")`` exists and
    why ``stream()`` uses the incremental decoder below instead.
    """
    return data if isinstance(data, str) else data.decode("utf-8", "replace")


def _proc_bytes(data: Union[str, bytes]) -> bytes:
    """The other direction: a control plane that answered in text (old, or a
    proxy that rewrote the query) still owes a ``bytes`` caller bytes."""
    return data.encode("utf-8", "surrogatepass") if isinstance(data, str) else data


class _ProcChunkDecoder:
    """Turns ``stream()``'s wire chunks into what the CALLER asked for.

    One incremental decoder per stream, carried ACROSS reconnects on purpose: a
    resume asks for exactly the next byte, so a character split over the seam of
    a dropped connection or the server's 30-minute cap still reassembles. The
    decoders are reset only where bytes are genuinely GONE (``dropped``),
    because feeding a decoder the far side of a hole corrupts the first
    character after it — the held bytes there belong to a character whose tail
    the ring buffer evicted, and they are dropped with it.

    In ``bytes`` mode (``encoding="base64"``) nothing is held: the caller wanted
    the exact bytes and gets each chunk as it lands.
    """

    def __init__(self, text: bool = True):
        self._text = text
        self._dec: Dict[str, Any] = {}

    def _decoder(self, stream: str) -> Any:
        dec = self._dec.get(stream)
        if dec is None:
            dec = codecs.getincrementaldecoder("utf-8")("replace")
            self._dec[stream] = dec
        return dec

    def chunk(self, stream: str, data: Union[str, bytes], dropped: int) -> Union[str, bytes]:
        if not self._text:
            return _proc_bytes(data)
        if dropped:
            self._dec.pop(stream, None)
        # A frame that came back as text (an old control plane, a proxy that
        # dropped our encoding= query) is already decoded — and already mangled
        # if it was cut. Passing it through is the best that is left; feeding a
        # str to the byte decoder would be a TypeError on a path that only ever
        # runs against something unusual.
        if isinstance(data, str):
            return data
        return cast(str, self._decoder(stream).decode(data))


def _exit_signal(raw: Any) -> Optional[int]:
    """The wire's ``signal`` — which signal ended the process — or None.

    Renamed to ``exit_signal`` everywhere it lands, because ``Process.signal()``
    is the method that SENDS a signal and an attribute of that name would shadow
    it on every handle. This one is an outcome, never a request.

    A MISSING field and a literal 0 both become None. The guest omits ``signal``
    unless the process was signal-terminated, and 0 is not a signal a process can
    be killed by, so absent and 0 are the same answer — folding them into one
    value is what makes ``exit_signal is not None`` an honest "was it killed?".

    It exists so a caller need not reverse the 128+N arithmetic in ``exit_code``
    — but the reason it has to exist is that the arithmetic is AMBIGUOUS: a
    process killed by SIGTERM and one that called ``exit(143)`` both report
    ``exit_code == 143``, and only this field separates them.
    """
    # bool first: True is an int in Python, and a proxy that coerced the field
    # would otherwise be read as "killed by signal 1" (SIGHUP).
    if isinstance(raw, bool) or not isinstance(raw, int):
        return None
    return raw or None


def _to_process_logs(raw: Any, text: bool = True) -> ProcessLogs:
    r = raw if isinstance(raw, dict) else {}
    # Trust the reply's own `encoding` rather than what we asked for: it is what
    # the payload was actually encoded with, and an old/proxied control plane
    # that answered in text must not have its bytes run through b64decode.
    wire = "base64" if r.get("encoding") == "base64" else "utf8"
    # …and `encoding` on the dataclass describes what the CALLER is holding,
    # which is now a different question from what came over the wire.
    encoding = "utf8" if text else "base64"
    out = _decode_proc_payload(r.get("stdout"), wire)
    err = _decode_proc_payload(r.get("stderr"), wire)
    return ProcessLogs(
        stdout=_proc_text(out) if text else _proc_bytes(out),
        stderr=_proc_text(err) if text else _proc_bytes(err),
        stdout_offset=int(r.get("stdout_offset") or 0),
        stderr_offset=int(r.get("stderr_offset") or 0),
        stdout_dropped=int(r.get("stdout_dropped") or 0),
        stderr_dropped=int(r.get("stderr_dropped") or 0),
        running=r.get("running") is True,
        drained=r.get("drained") if isinstance(r.get("drained"), bool) else None,
        # exit_code is meaningless while the process runs (the guest sends 0),
        # so it is None there rather than a zero a caller would read as success.
        exit_code=None if r.get("running") is True else int(r.get("exit_code") or 0),
        exit_signal=None if r.get("running") is True else _exit_signal(r.get("signal")),
        encoding=encoding,
        timed_out=r.get("timed_out") if isinstance(r.get("timed_out"), bool) else None,
    )


class _SSEFrames:
    """Line-at-a-time SSE reassembler, shared by the sync and async streams.

    Kept as a fed object rather than a generator because the two clients read
    their lines through different call shapes (``iter_lines`` vs
    ``aiter_lines``) and duplicating the framing is how the two halves start
    disagreeing about, say, whether a keepalive comment is an event.
    """

    def __init__(self) -> None:
        self.event = "message"
        self.data: List[str] = []

    def feed(self, line: str) -> Optional[Tuple[str, str]]:
        """Returns a complete ``(event, data)`` frame, or None for a line that
        did not finish one. ``: keepalive`` comments dissolve into None: they
        exist to keep proxies from reaping an idle connection, and a caller must
        never have to filter them out of its own loop."""
        if line == "":
            frame = (self.event, "\n".join(self.data))
            self.event, self.data = "message", []
            return frame if frame[0] != "message" or frame[1] else None
        if line.startswith("event:"):
            self.event = line[6:].strip()
        elif line.startswith("data:"):
            self.data.append(line[5:].strip())
        return None


def _to_process_event(event: str, data: str) -> Optional[ProcessEvent]:
    """Turn one SSE frame into a ProcessEvent, or None for a frame with nothing
    for the caller in it (a keepalive, a malformed payload).

    ``error`` is deliberately NOT mapped here: the stream loops treat it as a
    broken connection and reconnect from the last offset, which is the whole
    point of an offset-addressed protocol — the control plane emits it when it
    loses contact with the guest, and a guest that comes back mid-build should
    not cost the caller the rest of the log."""
    if event not in ("stdout", "stderr", "exit", "end"):
        return None
    try:
        payload = _json.loads(data)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    if event in ("stdout", "stderr"):
        # Same rule as _to_process_logs: the frame states its own encoding.
        encoding = "base64" if payload.get("encoding") == "base64" else "utf8"
        return ProcessEvent(
            type=event, data=_decode_proc_payload(payload.get("data"), encoding),
            encoding=encoding, offset=int(payload.get("offset") or 0),
            dropped=int(payload.get("dropped") or 0))
    return ProcessEvent(
        type=event,
        exit_code=payload.get("exit_code") if isinstance(payload.get("exit_code"), int) else None,
        exit_signal=_exit_signal(payload.get("signal")),
        timed_out=payload.get("timed_out") if isinstance(payload.get("timed_out"), bool) else None,
        reason=payload.get("reason") if isinstance(payload.get("reason"), str) else None,
        stdout_offset=payload.get("stdout_offset") if isinstance(payload.get("stdout_offset"), int) else None,
        stderr_offset=payload.get("stderr_offset") if isinstance(payload.get("stderr_offset"), int) else None,
    )


def _sse_error_frame(event: str, data: str) -> Optional[str]:
    """The control plane's ``error`` frame, as a message — None for every other
    frame. Split out from _to_process_event because the two stream loops need to
    act on it (reconnect) rather than hand it to the caller."""
    if event != "error":
        return None
    try:
        payload = _json.loads(data)
    except ValueError:
        return data or "the process stream failed"
    if isinstance(payload, dict) and isinstance(payload.get("error"), str):
        return cast(str, payload["error"])
    return data or "the process stream failed"


def _apply_proc_record(proc: Any, raw: Any) -> None:
    """Copy one ManagedProc record onto a Process handle.

    Shared by the sync and async handles so the two can never disagree about
    what a record means — in particular about ``exit_code``, which the guest
    always sends and which is MEANINGLESS while ``running`` is true. Handing
    back the guest's placeholder 0 there would read as "finished, success" to
    every caller that checks the code without checking ``running`` first, so it
    is None until the process has actually exited.
    """
    r = raw if isinstance(raw, dict) else {}
    if isinstance(r.get("handle"), str):
        proc.handle = r["handle"]
    if isinstance(r.get("pid"), int):
        proc.pid = r["pid"]
    if isinstance(r.get("cmd"), list):
        proc.cmd = _str_list(r["cmd"])
    if isinstance(r.get("pty"), bool):
        proc.pty = r["pty"]
    if isinstance(r.get("running"), bool):
        proc.running = r["running"]
        proc.exit_code = None if r["running"] else int(r.get("exit_code") or 0)
        # Assigned in the same breath as exit_code, and always — a record that
        # says the process is running, or one for a normal exit, has to CLEAR a
        # signal an earlier record left on the handle, or a refreshed handle
        # would keep reporting a kill that is no longer what happened.
        proc.exit_signal = None if r["running"] else _exit_signal(r.get("signal"))
    if isinstance(r.get("started_at"), int):
        proc.started_at = r["started_at"]
    if isinstance(r.get("exited_at"), int):
        proc.exited_at = r["exited_at"] or None
    if isinstance(r.get("timed_out"), bool):
        proc.timed_out = r["timed_out"]
    if isinstance(r.get("stdout_len"), int):
        proc.stdout_len = r["stdout_len"]
    if isinstance(r.get("stderr_len"), int):
        proc.stderr_len = r["stderr_len"]
    # Present only on a GET that carried ?wait_ms=. Named apart from the
    # record's own `timed_out` on purpose: this one says the WAIT gave up and
    # the process is still running, and fusing the two would let a caller
    # conclude a healthy long build had been killed.
    if isinstance(r.get("wait_timed_out"), bool):
        proc.wait_timed_out = r["wait_timed_out"]


def _normalize_proc_cmd(cmd: Union[str, List[str]]) -> List[str]:
    """The argv the guest will actually run — a plain string is wrapped in
    ``sh -c`` by the API, so mirror that here rather than letting the handle
    report a ``cmd`` that differs from what ``process.list()`` comes back with."""
    return ["sh", "-c", cmd] if isinstance(cmd, str) else list(cmd)


# Client-side reconnect budget for stream(). Five is enough to ride out a
# resume rebinding the guest's vsock listener or a proxy dropping an idle
# connection, and small enough that a genuinely dead guest surfaces in seconds
# instead of retrying forever. The budget RESETS whenever a connection produced
# at least one event, so a long build is never capped at five reconnects total.
_PROC_STREAM_RECONNECTS = 5
_PROC_STREAM_BACKOFF_MAX = 2.0
# How long a connection has to have lived for its `end` frame to be believable
# as the server's 30-minute duration cap. An `end` that comes back INSTANTLY is
# not a capped connection, it is something upstream closing us (a misconfigured
# cap, a proxy synthesizing the frame) — and since a real cap is a continuation
# that costs no retry budget, believing that one would turn a tail into an
# unthrottled request loop that never gives up. Below this, it is charged to the
# budget like any other failed connection.
_PROC_STREAM_MIN_CAP_SECONDS = 1.0


class _ProcStreamer:
    """Every decision ``stream()`` makes, with none of the I/O.

    The sync and async loops differ only in ``with`` vs ``async with``,
    ``iter_lines`` vs ``aiter_lines`` and which sleep they call. Everything that
    is a RULE — what the wire encoding is, which events are terminal, when a
    reconnect costs retry budget, where the offsets come from — lives here, so
    the two halves cannot drift on the question this class exists to answer: the
    server's ``end`` frame means "this CONNECTION is over", never "this process
    is over".
    """

    def __init__(self, encoding: str = "utf8", max_seconds: int = 1800,
                 max_reconnects: int = _PROC_STREAM_RECONNECTS,
                 stdout_offset: int = 0, stderr_offset: int = 0):
        self.stdout_offset = max(0, int(stdout_offset))
        self.stderr_offset = max(0, int(stderr_offset))
        self.max_seconds = max_seconds
        self.max_reconnects = max_reconnects
        self._decoder = _ProcChunkDecoder(text=encoding != "base64")
        self._attempts = 0
        self._progressed = False
        self._capped = False
        self._error: Optional[str] = None
        self._opened_at = 0.0

    @property
    def params(self) -> Dict[str, Any]:
        """Query for the next connection — always at the offsets already seen,
        so a resume asks for exactly the next byte."""
        return {"encoding": _PROC_WIRE_ENCODING, "max_seconds": self.max_seconds,
                "stdout_offset": self.stdout_offset, "stderr_offset": self.stderr_offset}

    def opened(self) -> None:
        """A connection just opened; per-connection state starts over."""
        self._progressed = False
        self._capped = False
        self._error = None
        self._opened_at = time.monotonic()

    def on_frame(self, frame: Tuple[str, str]) -> Tuple[str, Optional[ProcessEvent]]:
        """One SSE frame → what the loop should do with it:

        ``skip``   nothing for the caller (a keepalive, a malformed payload);
        ``yield``  hand this event over and keep reading;
        ``final``  hand this event over and RETURN — the process exited;
        ``break``  this connection is finished (capped, or the control plane
                   reported it lost contact); the loop resumes from the offsets.
        """
        err = _sse_error_frame(*frame)
        if err is not None:
            self._error = err
            return ("break", None)
        ev = _to_process_event(*frame)
        if ev is None:
            return ("skip", None)
        if ev.type in ("stdout", "stderr"):
            # `progressed` is "this connection DELIVERED something", which is
            # what clears the retry budget and what makes a duration cap
            # believable. An `end` frame is not delivery — counting it would let
            # a server that caps instantly and empty loop here forever, since a
            # cap costs no budget.
            self._progressed = True
            ev.data = self._decoder.chunk(ev.type, ev.data, ev.dropped)
            ev.encoding = "base64" if isinstance(ev.data, bytes) else "utf8"
            if ev.type == "stdout":
                self.stdout_offset = ev.offset or self.stdout_offset
            else:
                self.stderr_offset = ev.offset or self.stderr_offset
            return ("yield", ev)
        self._take_offsets(ev)
        if ev.type == "exit":
            self._progressed = True
            return ("final", ev)
        # `end`: the server's per-connection duration cap. Swallowed here — the
        # caller sees the `reconnect` this turns into, not a terminal event.
        self._capped = True
        return ("break", None)

    def transport_error(self, e: BaseException) -> None:
        """The socket died. Same meaning as an `error` frame to this loop:
        reopen at the offsets already reached."""
        self._error = f"{e.__class__.__name__}: {e}"

    def closed(self, route: str) -> Tuple[ProcessEvent, float]:
        """The connection is gone. Returns the ``reconnect`` event to yield and
        how long to wait first — or raises once the budget is spent.

        A capped connection is a CONTINUATION, not a failure, and spends no
        budget: a stream that runs for days crosses the 30-minute cap dozens of
        times and must not be abandoned for it. Only genuine drops count, and
        any connection that delivered events clears the count, so a stream that
        flaps for hours while still producing output is never given up on.
        """
        elapsed = time.monotonic() - self._opened_at
        capped_ok = self._capped and (self._progressed or elapsed >= _PROC_STREAM_MIN_CAP_SECONDS)
        if self._progressed or capped_ok:
            self._attempts = 0
        else:
            self._attempts += 1
        if self._attempts > self.max_reconnects:
            # `_error` is None when the socket simply ended with no terminal
            # event and no error frame — say that, rather than printing "None"
            # at the one moment the caller is trying to find out what happened.
            why = self._error or ("the server capped the connection with no output"
                                  if self._capped else
                                  "the stream ended without an exit event")
            raise PlatinumConnectionError(
                None, f"GET {route} kept dropping ({self.max_reconnects} reconnects from "
                      f"stdout_offset={self.stdout_offset}): {why}")
        # Back off ONLY after a connection that produced nothing. A stream that
        # delivered output and then dropped is resumed immediately — the caller
        # is mid-build and a fixed nap there is latency for nothing — while a
        # connection that fails empty is exponentially spaced, capped: a guest
        # rebinding its vsock listener is back within a second, and a guest that
        # is gone must not be hammered.
        if self._attempts:
            delay = min(0.25 * (2 ** self._attempts), _PROC_STREAM_BACKOFF_MAX)
        else:
            # The one case where a no-budget continuation still naps: a cap that
            # came back too fast to be real, on a connection that did produce
            # output (so it is not charged above). Throttled rather than trusted.
            delay = 0.25 if self._capped and elapsed < _PROC_STREAM_MIN_CAP_SECONDS else 0.0
        return (ProcessEvent(
            type="reconnect", attempt=self._attempts,
            reason="max_duration" if self._capped else (self._error or "disconnected"),
            stdout_offset=self.stdout_offset, stderr_offset=self.stderr_offset), delay)

    def _take_offsets(self, ev: ProcessEvent) -> None:
        """`exit` and `end` both carry the authoritative offsets — take them
        before resuming, since they account for bytes the chunk events never
        covered (a stream the caller opened at a non-zero offset, a drain)."""
        if ev.stdout_offset is not None:
            self.stdout_offset = ev.stdout_offset
        if ev.stderr_offset is not None:
            self.stderr_offset = ev.stderr_offset


class Process:
    """Handle on one managed process. Obtained from ``sandbox.process.start()``,
    ``.get(handle)`` or ``.list()`` — never constructed directly.

    The fields are a snapshot taken when the handle was built; ``refresh()`` and
    ``wait()`` update them in place, the other methods do not.
    """

    def __init__(self, client: "Platinum", sandbox_id: str, raw: Any, *,
                 cmd: Optional[List[str]] = None):
        self._c = client
        self._sbx = sandbox_id
        self.handle: str = ""
        self.pid: int = 0
        #: argv as the guest runs it (a string command shows up ``sh -c``-wrapped).
        self.cmd: List[str] = cmd or []
        self.pty: bool = False
        #: A freshly started process is running until told otherwise — the create
        #: reply carries only handle/pid/pty, and reporting `running=False` there
        #: would make `if not p.running` true for every process ever started.
        self.running: bool = True
        #: None while running: the guest's record carries a placeholder 0 there.
        self.exit_code: Optional[int] = None
        #: WHICH signal killed it, None unless one did. Named apart from the
        #: ``signal()`` METHOD below, which sends one — this is the answer, not
        #: the request. It is the only way to tell a SIGTERM (``exit_code`` 143,
        #: ``exit_signal`` 15) from a program that called ``exit(143)`` itself
        #: (``exit_code`` 143, ``exit_signal`` None).
        self.exit_signal: Optional[int] = None
        self.started_at: Optional[int] = None
        self.exited_at: Optional[int] = None
        #: The PROCESS hit its own ``timeout_ms`` deadline and was SIGKILLed.
        self.timed_out: bool = False
        self.stdout_len: int = 0
        self.stderr_len: int = 0
        #: Set by ``wait()`` — the WAIT expired, the process is still running.
        self.wait_timed_out: Optional[bool] = None
        _apply_proc_record(self, raw)

    def __repr__(self) -> str:
        # A signalled process reads as `killed(SIGTERM)` rather than
        # `exited(143)`: the code alone is the ambiguous half of the answer.
        state = ("running" if self.running
                 else f"killed(signal {self.exit_signal})" if self.exit_signal is not None
                 else f"exited({self.exit_code})")
        return f"<Process {self.handle} pid={self.pid} {state}>"

    @property
    def _route(self) -> str:
        return f"/v1/sandboxes/{_resource_id_segment(self._sbx, 'sandbox id')}/processes/{_resource_id_segment(self.handle, 'process handle')}"

    def refresh(self) -> "Process":
        """GET the record and update this handle in place.

        Works for the whole retention window after exit (default 600s), so a
        client that was offline when the process finished still collects the
        exit code here instead of a 404.
        """
        _apply_proc_record(self, self._c.request("GET", self._route))
        return self

    def wait(self, timeout_ms: int = 300_000) -> "Process":
        """Block until the process exits, then return this handle (updated).

        The wait happens SERVER-side — one held request rather than a client
        poll loop, which at any sane interval is both slower to notice the exit
        and more vsock traffic. One wait is capped at 55s to stay below the
        control plane's 60s HTTP edge, so a longer ``timeout_ms`` is spent as
        consecutive 55s waits here; that is invisible to the caller except
        that ``wait(timeout_ms=3_600_000)`` works.

        Raises ``PlatinumTimeoutError`` when the budget expires — the process is
        left running, exactly as it was.
        """
        deadline = time.time() + timeout_ms / 1000.0
        while True:
            slice_ms = max(0, min(int((deadline - time.time()) * 1000), 55_000))
            _apply_proc_record(self, self._c.request(
                "GET", self._route, query={"wait_ms": slice_ms},
                timeout=slice_ms / 1000.0 + 10.0))
            if not self.running:
                return self
            if time.time() >= deadline:
                raise PlatinumTimeoutError(
                    None, f"process {self.handle} still running after {timeout_ms}ms "
                          f"(it was NOT killed — signal() or kill() to stop it)",
                    "process_wait_timeout")

    def logs(self, stdout_offset: int = 0, stderr_offset: int = 0,
             limit: Optional[int] = None, encoding: str = "utf8") -> ProcessLogs:
        """Read output from an absolute byte offset.

        Offsets are byte counts since the process started, NOT positions in a
        buffer: pass back the ``stdout_offset``/``stderr_offset`` you were given
        and the next read continues at exactly the next byte. ``0`` replays
        whatever the ring buffer still holds.

        ``encoding="base64"`` returns ``bytes`` decoded from the wire instead of
        ``str`` — use it for anything that is not text, since UTF-8 decoding
        replaces every invalid sequence with U+FFFD. It is also the only way to
        recover a character the read's own ``limit`` cut in half: the bytes are
        exact here, so the next read at ``stdout_offset`` completes it.

        Check ``stdout_dropped``/``stderr_dropped``: non-zero means the ring
        evicted bytes before this read reached them.
        """
        return _to_process_logs(self._c.request(
            "GET", f"{self._route}/logs",
            # base64 on the wire whatever the caller asked for — see
            # _PROC_WIRE_ENCODING for the U+FFFD this avoids.
            query=_compact({"stdout_offset": stdout_offset, "stderr_offset": stderr_offset,
                            "limit": limit, "encoding": _PROC_WIRE_ENCODING})),
            text=encoding != "base64")

    def stream(self, stdout_offset: int = 0, stderr_offset: int = 0,
               encoding: str = "utf8", max_seconds: int = 1800,
               max_reconnects: int = _PROC_STREAM_RECONNECTS) -> Iterator[ProcessEvent]:
        """Follow the output live, yielding :class:`ProcessEvent` frames::

            for chunk in p.stream():
                if chunk.type in ("stdout", "stderr"):
                    print(chunk.data, end="")

        The generator ends on ``exit`` — the process finished and its buffers
        were drained — and on nothing else. In particular the server's own
        30-minute per-connection cap is NOT the end of the stream: it arrives as
        a ``reconnect`` event with ``reason="max_duration"`` and the loop opens
        the next connection at the offsets it already has, so tailing a build
        that runs for four hours is one ``for`` loop, not the caller's own
        restart logic.

        A DROPPED CONNECTION IS NOT A LOST LOG. Because every chunk carries its
        absolute end offset, the loop reconnects at the last offset it saw, so
        the caller gets each byte exactly once across the break instead of a
        replayed or missing window. That covers a transport error, a stream
        that ends without a terminal event (a proxy hang-up), and the control
        plane's own ``error`` frame — which it emits when it loses contact with
        the guest, e.g. while a resume rebinds the vsock listener. Only those
        genuine failures spend ``max_reconnects``; the budget resets after any
        connection that produced events, and a 4xx (a sandbox that stopped, an
        agent too old for managed processes) is raised immediately rather than
        retried.

        Text chunks are decoded HERE, from base64, by a decoder carried across
        reconnects — a multi-byte character split by a poll boundary, a chunk
        boundary or a reconnect arrives whole rather than as two U+FFFD. Pass
        ``encoding="base64"`` for exact ``bytes`` instead.

        Breaking out of the loop closes the connection on the way out, which
        matters: an abandoned stream is a poll against the guest every 100ms for
        as long as the process lives.
        """
        route = f"{self._route}/stream"
        st = _ProcStreamer(encoding, max_seconds, max_reconnects, stdout_offset, stderr_offset)
        while True:
            st.opened()
            try:
                with self._c._http.stream("GET", self._c.api_url + route, params=st.params,
                                          timeout=max_seconds + 30.0) as r:
                    if r.status_code >= 400:
                        r.read()
                        try:
                            body: Any = r.json()
                        except Exception:
                            body = r.text
                        raise _error_from_response("GET", route, r.status_code, body)
                    frames = _SSEFrames()
                    stop = False
                    for line in r.iter_lines():
                        frame = frames.feed(line)
                        if frame is None:
                            continue
                        action, ev = st.on_frame(frame)
                        if action == "skip":
                            continue
                        if action == "break":
                            break
                        yield cast(ProcessEvent, ev)
                        if action == "final":
                            stop = True
                            break
                    if stop:
                        return
            # Every transport failure is one class here (TimeoutException is
            # itself an HTTPError) because they all mean the same thing to this
            # loop: the socket is gone, reopen it at the offset we reached.
            except httpx.HTTPError as e:
                st.transport_error(e)
            resume, delay = st.closed(route)
            yield resume
            if delay:
                time.sleep(delay)

    def stdin(self, data: _Bytes, close: bool = False) -> int:
        """Write to the process's stdin; returns the number of bytes written.

        ``str`` is sent as text, ``bytes`` as base64 (exact). In PTY mode the
        bytes reach the PTY master, so this is also how keystrokes and control
        characters are delivered. ``close=True`` closes the pipe AFTER the
        write, which is the only way an EOF-terminated reader (``sort``, a REPL
        fed a script) ever finishes.
        """
        r = self._c.request("POST", f"{self._route}/stdin", json=_proc_stdin_body(data, close))
        return int((r or {}).get("written") or 0)

    def close_stdin(self) -> None:
        """Send EOF without writing anything — ``stdin(b"", close=True)``."""
        self.stdin(b"", close=True)

    def signal(self, signal: Union[int, str], group: Optional[bool] = None) -> None:
        """Signal the process by number (``15``) or name (``"SIGTERM"``/``"TERM"``).

        ``group`` is left unset by default so the guest's own default (the whole
        process group) applies — signalling only the direct child leaves a
        shell's real work running and reparented to PID 1. Pass ``group=False``
        to target just the child.
        """
        self._c.request("POST", f"{self._route}/signal",
                        json=_compact({"signal": signal, "group": group}))

    def kill(self) -> None:
        """SIGKILL the process group. The RECORD is retained, so the final logs
        and the exit code are still readable afterwards — which is what makes
        this safe to call when you are not sure it already finished. Idempotent.
        """
        self._c.request("DELETE", self._route)

    def resize(self, cols: int, rows: int) -> None:
        """Resize the PTY. PTY-mode processes only (409 ``not_a_pty`` otherwise)."""
        self._c.request("POST", f"{self._route}/resize", json={"cols": cols, "rows": rows})


class _SandboxProcesses:
    """Long-running processes that outlive the call that started them —
    ``sandbox.process``.

        p = sbx.process.start(["python", "-m", "http.server", "8000"])
        for chunk in p.stream():
            ...
        p.signal("SIGTERM")

    Requires an in-VM agent that implements the managed-process verbs; an older
    guest answers 409 ``managed_procs_unsupported`` (rebuild the template).
    ``exec`` is unaffected on such a box.
    """

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def start(self, cmd: Union[str, List[str]], cwd: Optional[str] = None,
              env: Optional[Dict[str, str]] = None, pty: Optional[bool] = None,
              cols: Optional[int] = None, rows: Optional[int] = None,
              timeout_ms: Optional[int] = None) -> Process:
        """Start a process and return immediately with a handle on it.

        ``cmd`` is argv (``["python", "-m", "http.server"]``, direct execve) or
        a plain string (wrapped in ``sh -c`` by the API). ``env`` is merged over
        the sandbox's own create-time env vars, so a value set here wins.

        ``pty=True`` allocates a PTY, which inherently MERGES the streams: all
        output then arrives on stdout and stderr stays empty. ``timeout_ms``
        arms a guest-side deadline (0/omitted = none), after which the process
        group is SIGKILLed and the record is marked ``timed_out`` — it stays
        readable, so the kill is never silent.
        """
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes",
                            json=_proc_start_body(cmd, cwd, env, pty, cols, rows, timeout_ms))
        return Process(self._c, self._id, r, cmd=_normalize_proc_cmd(cmd))

    # Annotated with typing.List, not the builtin: `list` is shadowed by the
    # list() method below in this class body (same reason as _Sandboxes.children).
    def list(self) -> List[Process]:
        """Every record the guest's registry holds, INCLUDING processes that
        already exited but are still inside the retention window (default 600s).
        That inclusion is the point: a client that was offline when a process
        finished still finds its exit code and final logs here."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes")
        procs = (r or {}).get("procs") or []
        return [Process(self._c, self._id, p) for p in procs]

    def get(self, handle: str) -> Process:
        """One record by handle. Raises ``NotFoundError`` once the retention
        window has passed (or if the VM was stopped after it started — handles
        are unique per agent boot)."""
        return Process(self._c, self._id, self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes/{_resource_id_segment(handle, 'process handle')}"))


class _SandboxSecrets:
    """Org secrets attached to THIS sandbox — the wiring on one box, as opposed
    to ``client.secrets`` (the org's credential inventory). Both are live and
    neither replaces the other: ``client.secrets.bind``/``.unbind`` are keyed
    on a binding id; these three are keyed on the alias you chose."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def list(self) -> dict[str, Any]:
        """GET /:id/secrets — what this box can spend, and whether it is live
        yet. Descriptors only: no value, no placeholder, not even a redaction
        marker standing in for one. Readable with a ``sandbox:<id>`` key, so an
        agent INSIDE the box can find out whether its credential is armed and
        for which host, rather than debugging a 503 with no information.

            s = sbx.secrets.list()
            if s["state"] != "armed": ...   # "arming" -> retry; "unavailable" -> fix something
        """
        return _to_sandbox_secrets(self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets"))

    def set(self, secrets: List[Any]) -> dict[str, Any]:
        """PUT /:id/secrets — make the attached set be EXACTLY this.

        Declarative, so re-sending an unchanged set is genuinely a no-op: the
        diff is computed on (secret, alias, header) server-side, in one
        transaction, and an entry that did not change keeps its row rather
        than being re-minted — which would disarm and re-arm every credential
        on the box on every deploy. ``set([])`` detaches everything.

            sbx.secrets.set(["search-api", {"secret": "openai", "header": "authorization"}])

        Needs ``secrets:use``; a ``sandbox:<id>`` key cannot call this, which
        is what stops a box arming itself.
        """
        body = {"secrets": [_serialize_secret_attach(e) for e in secrets]}
        return _to_sandbox_secrets(self._c.request(
            "PUT", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets", json=body))

    def detach(self, alias: str) -> dict[str, Any]:
        """DELETE /:id/secrets/:alias — drop one, by the key you gave it.

        CHECK ``["warning"]`` ON THE RESULT, exactly as with
        ``client.secrets.unbind()``: the revoke always lands, but a host that
        refuses the re-pushed egress policy leaves this sandbox's requests to
        that hostname failing CLOSED.
        """
        return _to_sandbox_secrets(self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets/{_secret_path(alias)}"))


class _SandboxShare:
    """virtio-fs bulk transfer — works while the sandbox is paused."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def info(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/info"))

    def list(self, path: str = "") -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/list", query={"path": path}))

    def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/stat", query={"path": path}))

    def get(self, path: str, timeout: float = _SHARE_TIMEOUT) -> bytes:
        return cast("bytes", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/get",
                               query={"path": path}, raw=True, timeout=timeout))

    def put(self, path: str, body: _Bytes, timeout: float = _SHARE_TIMEOUT) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/put",
                               query={"path": path}, content=body, timeout=timeout))

    def mkdir(self, path: str) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/mkdir", query={"path": path})

    def delete(self, path: str, recursive: bool = False) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/share/delete",
                        query={"path": path, "recursive": "1" if recursive else None})


# ───────────────────────── template builder ─────────────────────────


def _compact(d: dict[str, Any]) -> dict[str, Any]:
    """Drop None values so unset optionals are ABSENT on the wire — the API
    validates optional fields with schemas that reject explicit null."""
    return {k: v for k, v in d.items() if v is not None}


# ───────────────────────── network policy ─────────────────────────

#: ``0.0.0.0/0`` — every destination. Prefer the selector form
#: (``lambda ctx: [ctx.all_traffic]``), which reads better and cannot be
#: typo'd; this constant stays for callers that want the literal.
ALL_TRAFFIC = "0.0.0.0/0"


@dataclass
class NetworkSelectorCtx:
    """Context handed to the ``allow_out`` / ``deny_out`` callables."""
    all_traffic: str
    rules: dict[str, Any]


def serialize_network(network: dict[str, Any]) -> dict[str, Any]:
    """Resolve the selector callables in a network config into plain JSON.

    The config mirrors the TS SDK:

        {
          "allow_out": ["api.example.com", "8.8.8.8"],   # IPs, CIDRs, hostnames, *.wildcards
          "deny_out":  lambda ctx: [ctx.all_traffic],     # addresses only
          "rules": {"api.example.com": [{"transform": {"headers": {"X-H": "v"}}}]},
          "allow_internet_access": False,
        }

    **Allow always wins over deny.** Using a hostname requires denying
    everything else, so a domain list cannot read like a restriction while
    leaving egress open. Registering a rule grants no egress by itself —
    reference the host in ``allow_out`` too
    (``lambda ctx: list(ctx.rules.keys())``).

    camelCase keys are accepted as aliases so a config can be shared verbatim
    with the TS SDK.
    """
    rules = network.get("rules") or {}
    ctx = NetworkSelectorCtx(all_traffic=ALL_TRAFFIC, rules=rules)

    def resolve(v: Any) -> Any:
        return v(ctx) if callable(v) else v

    out: dict[str, Any] = {}
    allow_out = resolve(network.get("allow_out", network.get("allowOut")))
    deny_out = resolve(network.get("deny_out", network.get("denyOut")))
    internet = network.get("allow_internet_access", network.get("allowInternetAccess"))
    if allow_out is not None:
        out["allow_out"] = list(allow_out)
    if deny_out is not None:
        out["deny_out"] = list(deny_out)
    if network.get("rules") is not None:
        out["rules"] = rules
    if internet is not None:
        out["allow_internet_access"] = internet
    return out


@dataclass
class Template:
    """Declarative image builder — parity with the TS ``Template``.

        tpl = (Template.from_python_image("3.12-slim")
                       .pip_install(["fastapi", "uvicorn"])
                       .workdir("/app")
                       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
                       .ready_cmd("curl -fsS http://127.0.0.1:8000/health"))
        result = tpl.build(dn, name="my-agent")     # POST /v1/templates/from-spec

    Or pass it inline to ``sandboxes.create(image=tpl, ...)`` (no explicit name;
    Platinum derives a deterministic ``inline-<hash>`` template).

    Kept a dataclass (same field layout as 0.1.0) so existing construction,
    equality and ``dataclasses.asdict`` use keeps working — prefer the
    ``entrypoint()``/``ready_cmd()`` chain methods over the underscore fields.
    """

    base: str
    steps: list[dict[str, Any]] = field(default_factory=list)
    _entrypoint: Optional[str] = None
    _ready_cmd: Optional[str] = None

    # ── base image factories ──
    @staticmethod
    def from_image(ref: str) -> "Template":
        return Template(ref)

    @staticmethod
    def from_python_image(version: str) -> "Template":
        return Template(f"python:{version}")

    @staticmethod
    def from_node_image(version: str) -> "Template":
        return Template(f"node:{version}")

    @staticmethod
    def from_bun_image(version: str) -> "Template":
        return Template(f"oven/bun:{version}")

    @staticmethod
    def from_ubuntu_image(version: str) -> "Template":
        return Template(f"ubuntu:{version}")

    @staticmethod
    def from_debian_image(version: str) -> "Template":
        return Template(f"debian:{version}")

    @staticmethod
    def from_alpine_image(version: str) -> "Template":
        return Template(f"alpine:{version}")

    # ── chain ops (return self for fluent chaining) ──
    def env(self, key: str, value: str) -> "Template":
        self.steps.append({"op": "env", "key": key, "value": value})
        return self

    def workdir(self, path: str) -> "Template":
        self.steps.append({"op": "workdir", "path": path})
        return self

    def user(self, user: str) -> "Template":
        self.steps.append({"op": "user", "user": user})
        return self

    def run_cmd(self, cmd: str) -> "Template":
        self.steps.append({"op": "run", "cmd": cmd})
        return self

    def pip_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "pip", "packages": packages})
        return self

    def npm_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "npm", "packages": packages})
        return self

    def apt_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "apt", "packages": packages})
        return self

    def container_runtime(self) -> "Template":
        """Include the complete guest kernel module tree for nested containers."""
        self.steps.append({"op": "kernel_modules", "profile": "container"})
        return self

    def copy(self, src: Union[str, bytes], dst: str, mode: Optional[str] = None) -> "Template":
        """Inline copy. Small files only (<256 KiB). ``src`` is a local path
        (read from disk) or raw ``bytes``."""
        if isinstance(src, str):
            with open(src, "rb") as f:
                raw = f.read()
        else:
            raw = bytes(src)
        if len(raw) > 256 * 1024:
            raise ValueError("copy(): file too large for inline (>256 KiB). PUT it after build.")
        step = {"op": "copy", "content_b64": base64.b64encode(raw).decode(), "dst": dst}
        if mode is not None:
            step["mode"] = mode
        self.steps.append(step)
        return self

    def entrypoint(self, cmd: str) -> "Template":
        self._entrypoint = cmd
        return self

    def ready_cmd(self, cmd: str) -> "Template":
        self._ready_cmd = cmd
        return self

    # ── build ──
    def to_spec(self, name: str, version: str = "1.0.0", *,
                default_cpu: int = 1, default_ram_mb: int = 512,
                default_disk_gb: int = 2, size_mb: int = 1024) -> dict[str, Any]:
        # _compact: unset entrypoint/ready_cmd must be ABSENT, not null — the
        # API's schema rejects explicit null (this 400'd every build that
        # didn't set both).
        return _compact({
            "name": name,
            "version": version,
            "base_image": self.base,
            "steps": self.steps,
            "entrypoint": self._entrypoint,
            "ready_cmd": self._ready_cmd,
            "default_cpu": default_cpu,
            "default_ram_mb": default_ram_mb,
            "default_disk_gb": default_disk_gb,
            "size_mb": size_mb,
        })

    def to_image_spec(self, *, default_cpu: Optional[int] = None,
                      default_ram_mb: Optional[int] = None,
                      default_disk_gb: Optional[int] = None,
                      size_mb: Optional[int] = None) -> dict[str, Any]:
        """Inline-image shape for ``POST /v1/sandboxes`` (no name/version —
        Platinum derives a deterministic ``inline-<hash>`` template)."""
        return _compact({
            "base_image": self.base,
            "steps": self.steps,
            "entrypoint": self._entrypoint,
            "ready_cmd": self._ready_cmd,
            "default_cpu": default_cpu,
            "default_ram_mb": default_ram_mb,
            "default_disk_gb": default_disk_gb,
            "size_mb": size_mb,
        })

    def build(self, dn: "Platinum", name: str, version: str = "1.0.0", *,
              default_cpu: int = 1, default_ram_mb: int = 512,
              default_disk_gb: int = 2, size_mb: int = 1024,
              wait_ms: int = 5 * 60_000) -> dict[str, Any]:
        """POST the spec to /v1/templates/from-spec and poll until the template
        leaves 'building'. Returns ``{id, name, state, build_logs?, content_hash?}``.
        ``wait_ms=0`` fires and returns immediately with state='building'; a
        non-zero wait that expires raises PlatinumTimeoutError (the build keeps
        running server-side — poll ``dn.templates.get(id)``)."""
        spec = self.to_spec(name, version, default_cpu=default_cpu,
                            default_ram_mb=default_ram_mb, default_disk_gb=default_disk_gb,
                            size_mb=size_mb)
        queued = dn.request("POST", "/v1/templates/from-spec", json=spec)
        tid = queued["id"]
        if wait_ms == 0:
            return {"id": tid, "name": name, "state": "building"}
        deadline = time.time() + wait_ms / 1000.0
        while time.time() < deadline:
            for t in dn.request("GET", "/v1/templates"):
                if t.get("id") == tid and t.get("state") in ("ready", "failed"):
                    # The list view strips buildLogs — fetch the detail row for
                    # logs/hash (fall back to whatever the list row carried).
                    detail = t
                    try:
                        got = dn.request("GET", f"/v1/templates/{_resource_id_segment(tid, 'template id')}")
                        if isinstance(got, dict):
                            detail = got
                    except PlatinumError:
                        pass
                    return {"id": tid, "name": name, "state": t["state"],
                            "build_logs": detail.get("buildLogs") or detail.get("build_logs"),
                            "content_hash": detail.get("contentHash") or detail.get("content_hash")}
            time.sleep(3.0)
        # Timing out is an error, not a result — silently returning 'building'
        # was indistinguishable from a real in-progress answer.
        raise PlatinumTimeoutError(
            {"id": tid, "name": name, "state": "building"},
            f"Template.build: template {tid} still building after {wait_ms}ms "
            f"(build continues server-side; poll templates.get('{tid}'))")


# ── async client ──────────────────────────────────────────────────────────
# Imported last so platinum.aio can reference every name defined above (this
# module is already in sys.modules and fully populated at this point).
from .aio import AsyncPlatinum, AsyncProcess, AsyncSandbox  # noqa: E402

__all__ += ["AsyncPlatinum", "AsyncSandbox", "AsyncProcess"]

# ── Workers: deploy a built module to the folder cells boot from ─────────────
def parse_jsonc(text: str) -> Any:
    """wrangler.jsonc is JSON with comments and trailing commas; strip both, outside strings."""
    out: list[str] = []
    i, n, in_str = 0, len(text), False
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_str:
            out.append(ch)
            if ch == "\\":
                out.append(nxt); i += 2; continue
            if ch == '"':
                in_str = False
            i += 1; continue
        if ch == '"':
            in_str = True; out.append(ch); i += 1; continue
        if ch == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            i += 2
            while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                i += 1
            i += 2; continue
        out.append(ch); i += 1
    import re as _re
    return _json.loads(_re.sub(r",(\s*[}\]])", r"\1", "".join(out)))


def manifest_from_wrangler(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """The manifest fields for POST /v1/workers/{name}/versions — what celld
    itself writes for this config (pinned by the TS SDK against a real one).
    The module is always uploaded as ``index.js``."""
    name = cfg.get("name")
    if not name:
        raise ValueError("wrangler config has no `name`")
    do_bindings = list((cfg.get("durable_objects") or {}).get("bindings") or [])
    sqlite: list[str] = []
    new_classes: list[str] = []
    for m in cfg.get("migrations") or []:
        for c in m.get("new_sqlite_classes") or []:
            if c not in sqlite:
                sqlite.append(c)
        for c in m.get("new_classes") or []:
            if c not in new_classes:
                new_classes.append(c)
    bindings: list[Dict[str, Any]] = []
    for b in do_bindings:
        entry: Dict[str, Any] = {"class_name": b["class_name"], "name": b["name"], "type": "durable_object_namespace"}
        if b.get("script_name"):
            entry["script_name"] = b["script_name"]
        bindings.append(entry)
    # celld's order: Durable Objects, then services, then vars. The Platinum build adds a
    # `__PT_SELF` service binding so a queue can deliver back into the Worker; without it
    # a deployed consumer never runs (measured on dev 2026-09-05).
    for sv in cfg.get("services") or []:
        s_entry: Dict[str, Any] = {"name": sv["binding"], "service": sv["service"], "type": "service"}
        if sv.get("environment"):
            s_entry["environment"] = sv["environment"]
        bindings.append(s_entry)
    for k in sorted((cfg.get("vars") or {}).keys()):
        v = cfg["vars"][k]
        bindings.append({"name": k, "text": v if isinstance(v, str) else _json.dumps(v), "type": "plain_text"})
    migrations: Dict[str, list[str]] = {}
    if sqlite:
        migrations["new_sqlite_classes"] = sqlite
    if new_classes:
        migrations["new_classes"] = new_classes
    raw: Dict[str, Any] = {"bindings": bindings}
    if cfg.get("compatibility_date"):
        raw["compatibility_date"] = cfg["compatibility_date"]
    raw["main_module"] = "index.js"
    raw["migrations"] = migrations
    return {"script_name": name, "main_module": "index.js", "do_classes": [b["class_name"] for b in do_bindings],
            "sqlite_classes": sqlite, "raw_metadata": raw}


class _Workers:
    """``client.workers`` — deploy without storage credentials."""
    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", "/v1/workers"))

    def get(self, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/workers/{_resource_id_segment(name, 'worker name')}"))

    def deploy_version(self, name: str, *, bundle: bytes, manifest: Dict[str, Any]) -> dict[str, Any]:
        """Upload a built module + manifest; the version is content-addressed."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/versions",
            files={"bundle": ("index.js", bundle, "application/javascript")}, data={"manifest": _json.dumps(manifest)}))

    def activate(self, name: str, version: str) -> dict[str, Any]:
        """Point the worker at a version; cells in the reply need a restart on celld 0.3.0."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/activate", json={"version": version}))

    def deploy(self, name: str, *, wrangler: Dict[str, Any], bundle: bytes) -> dict[str, Any]:
        """Build the manifest from wrangler config, upload, activate."""
        v = self.deploy_version(name, bundle=bundle, manifest=manifest_from_wrangler(wrangler))
        return self.activate(name, str(v["version"]))
