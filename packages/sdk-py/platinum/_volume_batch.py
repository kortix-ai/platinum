"""Volume handles: name-addressed file operations and batch uploads.

``Volume`` (sync) and ``AsyncVolume`` (in ``platinum.aio``) share everything
here: path normalization, the local directory walk, the tar builder, and the
batch engine. The engine is a generator of I/O steps; each client runs the
steps with its own transport, so the upload logic exists once.

Tar entry names are NFC-normalized. The API only addresses NFC paths and the
host extracts a tar entry byte for byte, so a decomposed name (what macOS file
APIs often return) would land on the volume under a spelling no later API call
could reach.
"""

from __future__ import annotations

import io
import os
import re
import shutil
import stat as _stat
import tarfile
import tempfile
import time
import unicodedata
from dataclasses import dataclass, field
from typing import IO, TYPE_CHECKING, Any, Callable, Dict, Generator, Iterator, List, Optional, Tuple, Union

from . import BatchUploadError, ConflictError, NotFoundError, PlatinumError, ValidationError

if TYPE_CHECKING:
    from . import Platinum

#: File data per archive request.
BATCH_BYTES = 64 * 1024 * 1024
#: Entries per archive request.
BATCH_MAX_ENTRIES = 5000
#: Above this a file goes as a multipart upload (JuiceFS volumes).
MULTIPART_THRESHOLD = 64 * 1024 * 1024
_CHUNK = 1024 * 1024
_RESERVED_PREFIXES = (".pt-upload-", ".pt-mpu-")
_VOLUME_ID = re.compile(r"^vol_[0-9A-HJKMNP-TV-Z]{26}$")

#: What a volume file can be uploaded from: a local path, bytes, or a binary
#: file object (other file-likes are copied to a temporary file when sent).
VolumeFileSource = Union[str, "os.PathLike[str]", bytes, bytearray, memoryview, IO[bytes]]
ProgressCallback = Callable[[Dict[str, Any]], None]


def _invalid(path: str, why: str) -> ValidationError:
    return ValidationError(0, None, f"invalid volume path {path!r}: {why}", "invalid_volume_path")


def normalize_volume_path(path: str, *, allow_root: bool = False) -> str:
    """Leading/trailing slashes dropped, NFC, and the control plane's refusals
    applied, so a bad path fails before anything is sent. ``""``, ``"/"`` and
    ``"."`` are the volume root, accepted only with ``allow_root``."""
    if not isinstance(path, str):
        raise _invalid(repr(path), "must be a string")
    p = unicodedata.normalize("NFC", path).strip("/")
    if p in ("", "."):
        if allow_root:
            return ""
        raise _invalid(path, "names the volume root, not a file")
    if len(p) > 1024:
        raise _invalid(path, "longer than 1024 characters")
    if re.search(r"%[0-9a-fA-F]{2}", p):
        raise _invalid(path, "percent-encoded sequences are not allowed")
    if "\\" in p:
        raise _invalid(path, "use forward slashes")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in p):
        raise _invalid(path, "contains a control character")
    try:
        p.encode("utf-8")
    except UnicodeEncodeError:
        raise _invalid(path, "contains malformed Unicode") from None
    if "\ufffd" in p:
        raise _invalid(path, "contains malformed Unicode")
    for part in p.split("/"):
        if part in ("", ".", ".."):
            raise _invalid(path, "contains an empty, dot, or traversal segment")
        if part == ".platinum-dir" or part.startswith(_RESERVED_PREFIXES):
            raise _invalid(path, f"{part!r} is a reserved name")
        if len(part.encode("utf-8")) > 255:
            raise _invalid(path, "a path component is longer than 255 bytes")
    return p


def join_volume_path(directory: str, child: str) -> str:
    return f"{directory}/{child}" if directory and child else (directory or child)


def _ancestors(path: str) -> List[str]:
    parts = path.split("/")
    return ["/".join(parts[:i]) for i in range(1, len(parts))]


# ───────────────────────── local sources ─────────────────────────


class _PreadReader(io.RawIOBase):
    """Reads a caller's file from offset 0 without moving its position."""

    def __init__(self, fd: int) -> None:
        self._fd = fd
        self._off = 0

    def readable(self) -> bool:
        return True

    def readinto(self, b: Any) -> int:
        data = os.pread(self._fd, len(b), self._off)
        b[:len(data)] = data
        self._off += len(data)
        return len(data)


@dataclass
class _File:
    remote: str
    size: int
    path: Optional[str] = None
    data: Optional[bytes] = None
    fileobj: Optional[IO[bytes]] = None
    owned: bool = False
    mode: int = 0o644
    mtime: float = field(default_factory=time.time)

    def reader(self) -> IO[bytes]:
        """A reader from byte 0 (the caller closes it)."""
        if self.data is not None:
            return io.BytesIO(self.data)
        if self.path is not None:
            return open(self.path, "rb")
        assert self.fileobj is not None
        return io.BufferedReader(_PreadReader(self.fileobj.fileno()))

    def close(self) -> None:
        if self.owned and self.fileobj is not None:
            self.fileobj.close()


def _real_fileno(obj: Any) -> Optional[int]:
    try:
        fd = obj.fileno()
        os.fstat(fd)
        return int(fd)
    except Exception:
        return None


def check_local_file(src: Any) -> None:
    """Eager checks for ``put_file``: a path must be a regular file, anything
    else must be bytes or readable."""
    if isinstance(src, (str, os.PathLike)):
        p = os.fspath(src)
        if not os.path.exists(p):
            raise ValidationError(0, None, f"local file not found: {p}", "local_path_not_found")
        if not os.path.isfile(p):
            raise ValidationError(0, None, f"not a regular file: {p}", "local_path_not_file")
    elif not isinstance(src, (bytes, bytearray, memoryview)) and not hasattr(src, "read"):
        raise ValidationError(0, None, f"cannot upload a {type(src).__name__}; pass bytes, a path, or a binary file object",
                              "unsupported_source")


def check_local_dir(src: Any) -> str:
    p = os.fspath(src)
    if not os.path.exists(p):
        raise ValidationError(0, None, f"local directory not found: {p}", "local_path_not_found")
    if not os.path.isdir(p):
        raise ValidationError(0, None, f"not a directory: {p}", "local_path_not_directory")
    return str(p)


def _resolve(remote: str, src: Any) -> _File:
    if isinstance(src, (str, os.PathLike)):
        p = os.fspath(src)
        st = os.stat(p)
        if not _stat.S_ISREG(st.st_mode):
            raise ValidationError(0, None, f"not a regular file: {p}", "local_path_not_file")
        return _File(remote, st.st_size, path=str(p), mode=st.st_mode & 0o7777, mtime=st.st_mtime)
    if isinstance(src, (bytes, bytearray, memoryview)):
        data = bytes(src)
        return _File(remote, len(data), data=data)
    if isinstance(src, io.BytesIO):
        data = src.getvalue()
        return _File(remote, len(data), data=data)
    fd = _real_fileno(src)
    if fd is not None and _stat.S_ISREG(os.fstat(fd).st_mode):
        return _File(remote, os.fstat(fd).st_size, fileobj=src)
    spool = tempfile.TemporaryFile()
    shutil.copyfileobj(src, spool, _CHUNK)
    spool.flush()
    return _File(remote, spool.tell(), fileobj=spool, owned=True)


@dataclass
class DirectoryPlan:
    directories: List[str]
    files: List[Tuple[str, str, os.stat_result]]
    skipped: List[str]


def plan_directory(root: str) -> DirectoryPlan:
    """Walk ``root`` without following symbolic links: regular files and
    directories (empty ones too) are kept; anything else is skipped and
    counted. Names are NFC-normalized and sorted."""
    plan = DirectoryPlan([], [], [])

    def walk(local: str, rel: str) -> None:
        with os.scandir(local) as it:
            entries = sorted(it, key=lambda e: e.name)
        for e in entries:
            name = unicodedata.normalize("NFC", e.name)
            child = f"{rel}/{name}" if rel else name
            st = e.stat(follow_symlinks=False)
            if _stat.S_ISDIR(st.st_mode):
                plan.directories.append(child)
                walk(e.path, child)
            elif _stat.S_ISREG(st.st_mode):
                plan.files.append((child, e.path, st))
            else:
                plan.skipped.append(child)

    walk(root, "")
    return plan


# ───────────────────────── tar ─────────────────────────


@dataclass
class TarEntry:
    name: str
    is_dir: bool
    file: Optional[_File] = None


def build_tar(entries: List[TarEntry]) -> Tuple[IO[bytes], int]:
    """Write ``entries`` as a PAX tar into a temporary file; return it rewound,
    with its size. Names are NFC-normalized."""
    out = tempfile.TemporaryFile()
    try:
        with tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for e in entries:
                info = tarfile.TarInfo(unicodedata.normalize("NFC", e.name))
                if e.is_dir:
                    info.type = tarfile.DIRTYPE
                    info.mode = 0o755
                    info.mtime = int(time.time())
                    tar.addfile(info)
                    continue
                f = e.file
                assert f is not None
                info.size = f.size
                info.mode = f.mode
                info.mtime = int(f.mtime)
                with f.reader() as r:
                    try:
                        tar.addfile(info, r)
                    except OSError as err:
                        raise ValidationError(0, None, f"{f.remote} changed size while it was being uploaded",
                                              "upload_source_changed") from err
        size = out.tell()
        out.seek(0)
        return out, size
    except BaseException:
        out.close()
        raise


def iter_chunks(f: IO[bytes], size: int) -> Iterator[bytes]:
    left = size
    while left > 0:
        chunk = f.read(min(_CHUNK, left))
        if not chunk:
            raise ValidationError(0, None, "a file changed size while it was being uploaded", "upload_source_changed")
        left -= len(chunk)
        yield chunk


# ───────────────────────── the batch engine ─────────────────────────


@dataclass
class Plan:
    dirs: List[str]
    files: List[_File]
    skipped: int

    def close(self) -> None:
        for f in self.files:
            f.close()


Item = Tuple[str, str, Any]  # ("file", remote, source) | ("dir", remote, local_dir)


def plan_items(items: List[Item]) -> Plan:
    """Read and validate everything local before the first request."""
    dirs: set[str] = set()
    files: Dict[str, _File] = {}
    skipped = 0

    def add(f: _File) -> None:
        dirs.update(_ancestors(f.remote))
        old = files.pop(f.remote, None)
        if old is not None:
            old.close()
        files[f.remote] = f

    try:
        for kind, remote, src in items:
            if kind == "file":
                add(_resolve(remote, src))
                continue
            plan = plan_directory(src)
            skipped += len(plan.skipped)
            if remote:
                dirs.update(_ancestors(remote))
                dirs.add(remote)
            for d in plan.directories:
                dirs.add(normalize_volume_path(join_volume_path(remote, d)))
            for rel, local, st in plan.files:
                add(_File(normalize_volume_path(join_volume_path(remote, rel)), st.st_size, path=local,
                          mode=st.st_mode & 0o7777, mtime=st.st_mtime))
    except BaseException:
        for f in files.values():
            f.close()
        raise
    return Plan(sorted(dirs), list(files.values()), skipped)


Step = Tuple[Any, ...]


def batch_steps(plan: Plan, *, driver: str, label: str, batch_bytes: int,
                on_progress: Optional[ProgressCallback]) -> Generator[Step, Any, Dict[str, Any]]:
    """The upload as a sequence of I/O steps, sent one at a time:

    * ``("archive", entries)`` -> the archive endpoint's reply
    * ``("mkdir", path)``
    * ``("upload", file, multipart)`` -> the upload reply

    A failed step is thrown back in at its ``yield``.
    """
    small = [f for f in plan.files if f.size < batch_bytes]
    large = [f for f in plan.files if f.size >= batch_bytes]
    total_files = len(plan.files)
    total_bytes = sum(f.size for f in plan.files)
    result: Dict[str, Any] = {"files": 0, "directories": 0, "bytes": 0, "batches": 0, "multipart": 0,
                              "skipped": plan.skipped, "engine": "files" if driver == "object_fuse" else "archive"}
    uploaded: List[str] = []

    batches: List[Tuple[List[TarEntry], List[_File]]] = []
    entries: List[TarEntry] = []
    members: List[_File] = []
    data = 0
    for d in plan.dirs:
        if len(entries) >= BATCH_MAX_ENTRIES:
            batches.append((entries, members))
            entries, members, data = [], [], 0
        entries.append(TarEntry(d, True))
    for f in small:
        if len(entries) >= BATCH_MAX_ENTRIES or (data + f.size > batch_bytes and members):
            batches.append((entries, members))
            entries, members, data = [], [], 0
        entries.append(TarEntry(f.remote, False, f))
        members.append(f)
        data += f.size
    if entries:
        batches.append((entries, members))

    def report(phase: str, **extra: Any) -> None:
        if on_progress:
            on_progress({"phase": phase, "batches": len(batches), "files": result["files"], "bytes": result["bytes"],
                         "total_files": total_files, "total_bytes": total_bytes, **extra})

    def stop(e: BaseException, failed: List[Dict[str, Any]], remaining: List[_File]) -> BatchUploadError:
        return BatchUploadError(
            f"batch upload to {label} stopped after {len(uploaded)} of {total_files} files: {e}",
            list(uploaded), failed, [f.remote for f in remaining], e)

    def failure(path: str, e: BaseException, uncertain: bool) -> Dict[str, Any]:
        return {"path": path, "uncertain": uncertain, "code": getattr(e, "code", None), "message": str(e)}

    def send_file(f: _File, rest: List[_File]) -> Generator[Step, Any, None]:
        multipart = driver != "object_fuse" and f.size > MULTIPART_THRESHOLD
        report("multipart" if multipart else "file", path=f.remote)
        try:
            out = yield ("upload", f, multipart)
        except Exception as e:
            raise stop(e, [failure(f.remote, e, False)], rest) from e
        if isinstance(out, dict) and out.get("upload_id") is not None:
            result["multipart"] += 1
        uploaded.append(f.remote)
        result["files"] += 1
        result["bytes"] += f.size

    def per_entry(start: int) -> Generator[Step, Any, None]:
        result["engine"] = "files"
        pending_dirs = [e.name for b in batches[start:] for e in b[0] if e.is_dir]
        pending_files = [f for b in batches[start:] for f in b[1]] + large
        for d in pending_dirs:
            try:
                yield ("mkdir", d)
            except ConflictError:
                pass
            except Exception as e:
                raise stop(e, [], pending_files) from e
            result["directories"] += 1
        for i, f in enumerate(pending_files):
            yield from send_file(f, pending_files[i + 1:])

    if result["engine"] == "files":
        yield from per_entry(0)
        return result
    for i, (batch, members) in enumerate(batches):
        report("archive", batch=i + 1)
        try:
            out = yield ("archive", batch)
        except ConflictError as e:
            if i == 0 and e.code == "shared_archive_unavailable":
                yield from per_entry(0)
                return result
            raise stop(e, [failure(f.remote, e, True) for f in members],
                       [f for b in batches[i + 1:] for f in b[1]] + large) from e
        except Exception as e:
            raise stop(e, [failure(f.remote, e, True) for f in members],
                       [f for b in batches[i + 1:] for f in b[1]] + large) from e
        result["batches"] += 1
        result["files"] += int(out.get("files", len(members)))
        result["directories"] += int(out.get("directories", 0))
        result["bytes"] += int(out.get("bytes", 0))
        uploaded.extend(f.remote for f in members)
    for i, f in enumerate(large):
        yield from send_file(f, large[i + 1:])
    return result


def default_create_spec(limits: Dict[str, Any], kwargs: Dict[str, Any]) -> Dict[str, Any]:
    """A create spec for ``from_name(create_if_missing=True)``: a JuiceFS
    Shared Volume sized by the organization's defaults unless told otherwise."""
    spec = {"type": "shared", "driver": "juicefs", **kwargs}
    if spec.get("size_gb") is None and spec.get("size_gib") is None:
        spec["size_gib"] = (limits.get("capacity") or {}).get("default_gib")
    if spec.get("driver") == "juicefs" and spec.get("inode_quota") is None:
        spec["inode_quota"] = (limits.get("inodes") or {}).get("default")
    return spec


def needs_limits(kwargs: Dict[str, Any]) -> bool:
    spec = {"type": "shared", "driver": "juicefs", **kwargs}
    if spec.get("type") != "shared":
        return False
    return (spec.get("size_gb") is None and spec.get("size_gib") is None) or \
        (spec.get("driver") == "juicefs" and spec.get("inode_quota") is None)


def is_volume_id(value: str) -> bool:
    return bool(_VOLUME_ID.match(value))


def unsupported(label: str) -> ValidationError:
    return ValidationError(0, None, f"volume {label} is a Local Volume; its files are reachable only from the "
                                    "sandbox it is attached to", "volume_files_unsupported")


def _driver_of(row: Dict[str, Any]) -> str:
    driver = row.get("driver")
    if isinstance(driver, str):
        return driver
    return "object_fuse" if row.get("type") == "shared" else "local"


# ───────────────────────── sync client ─────────────────────────


def _run_steps(steps: Generator[Step, Any, Dict[str, Any]], run: Callable[[Step], Any]) -> Dict[str, Any]:
    reply: Any = None
    error: Optional[BaseException] = None
    while True:
        try:
            step = steps.throw(error) if error is not None else steps.send(reply)
        except StopIteration as done:
            return dict(done.value)
        reply, error = None, None
        try:
            reply = run(step)
        except Exception as e:
            error = e


class VolumeBatchUpload:
    """Uploads queued with ``put_file``/``put_directory`` and sent together.

    Nothing is sent until the batch is flushed; paths and local files are
    checked right away. As a context manager it flushes when the block ends
    and discards everything if the block raised::

        with vol.batch_upload() as batch:
            batch.put_file("./model.bin", "/models/model.bin")
            batch.put_directory("./data", "/data")
        print(batch.result)

    On a JuiceFS volume small files travel as tar archives (up to 64 MiB of
    data or 5000 entries per request) and files of 64 MiB or more as resumable
    multipart uploads, one request at a time (a JuiceFS volume admits one
    writer at a time). An existing file at the same path is replaced. A
    failure part-way raises :class:`BatchUploadError`; nothing is rolled back.
    """

    def __init__(self, volume: "Volume", *, on_progress: Optional[ProgressCallback] = None,
                 batch_bytes: int = BATCH_BYTES) -> None:
        self.volume = volume
        self._items: List[Item] = []
        self._state = "open"
        self._on_progress = on_progress
        self._batch_bytes = batch_bytes
        self._result: Optional[Dict[str, Any]] = None
        self._error: Optional[BaseException] = None

    @property
    def result(self) -> Optional[Dict[str, Any]]:
        """The counts once the batch was sent successfully."""
        return self._result

    def _open(self) -> None:
        if self._state != "open":
            raise PlatinumError(0, None, f"this batch upload was already {'discarded' if self._state == 'discarded' else 'sent'}",
                                "batch_closed")

    def put_file(self, src: VolumeFileSource, remote_path: str) -> "VolumeBatchUpload":
        """Queue one file. ``src`` is a local path, bytes, or a binary file object."""
        self._open()
        remote = normalize_volume_path(remote_path)
        check_local_file(src)
        self._items.append(("file", remote, src))
        return self

    def put_directory(self, local_dir: Union[str, "os.PathLike[str]"], remote_dir: str = "/") -> "VolumeBatchUpload":
        """Queue a local directory tree below ``remote_dir`` ("/" = the volume
        root). Symbolic links and special files are skipped and counted."""
        self._open()
        remote = normalize_volume_path(remote_dir, allow_root=True)
        self._items.append(("dir", remote, check_local_dir(local_dir)))
        return self

    def discard(self) -> None:
        """Drop everything queued without sending it. A no-op once sent."""
        if self._state == "open":
            self._state = "discarded"
            self._items.clear()

    def flush(self) -> Dict[str, Any]:
        """Send everything queued. Calling it again returns the same outcome."""
        if self._error is not None:
            raise self._error
        if self._result is not None:
            return self._result
        if self._state == "discarded":
            raise PlatinumError(0, None, "this batch upload was discarded", "batch_discarded")
        self._state = "sent"
        try:
            self._result = self._run()
        except BaseException as e:
            self._error = e
            raise
        return self._result

    def _run(self) -> Dict[str, Any]:
        vol = self.volume
        if vol.driver == "local":
            raise unsupported(vol.label)
        plan = plan_items(self._items)
        try:
            steps = batch_steps(plan, driver=vol.driver, label=vol.label, batch_bytes=self._batch_bytes,
                                on_progress=self._on_progress)
            return _run_steps(steps, vol._run_step)
        finally:
            plan.close()

    def __enter__(self) -> "VolumeBatchUpload":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc_type is not None:
            self.discard()
            return
        if self._state == "open":
            self.flush()


class Volume:
    """A volume addressed by name or id, with file operations on plain paths.
    Paths are volume-relative; a leading ``/`` is accepted and ignored::

        vol = Volume.from_name("datasets", create_if_missing=True)
        vol.put_file("./train.csv", "/raw/train.csv")
        for entry in vol.listdir("/raw"):
            print(entry["path"], entry["size_bytes"])
    """

    def __init__(self, client: "Platinum", row: Dict[str, Any]) -> None:
        self.client = client
        self._row = row
        self.id: str = str(row["id"])
        self.name: str = str(row.get("name") or "")
        self.driver: str = _driver_of(row)

    def __repr__(self) -> str:
        return f"Volume(id={self.id!r}, name={self.name!r}, driver={self.driver!r})"

    @property
    def label(self) -> str:
        return self.name or self.id

    @classmethod
    def from_name(cls, name: str, *, client: Optional["Platinum"] = None, create_if_missing: bool = False,
                  timeout: float = 60.0, **create_kwargs: Any) -> "Volume":
        """The volume named ``name``. With ``create_if_missing`` a missing
        volume is created (a JuiceFS Shared Volume sized by the organization's
        defaults unless ``create_kwargs`` say otherwise) and its create is
        waited on. ``client`` defaults to ``Platinum()`` from the environment."""
        from . import Platinum as _Platinum
        c = client if client is not None else _Platinum()
        if not create_if_missing:
            return cls(c, c.volumes.get_by_name(name))
        try:
            return cls(c, c.volumes.get_by_name(name))
        except NotFoundError:
            pass
        limits = c.volumes.limits() if needs_limits(create_kwargs) else {}
        spec = default_create_spec(limits, create_kwargs)
        return cls(c, c.volumes.get_or_create(name, timeout=timeout, **spec))

    @classmethod
    def from_id(cls, volume_id: str, *, client: Optional["Platinum"] = None) -> "Volume":
        from . import Platinum as _Platinum
        c = client if client is not None else _Platinum()
        return cls(c, c.volumes.get(volume_id))

    @classmethod
    def lookup(cls, name_or_id: str, *, client: Optional["Platinum"] = None) -> "Volume":
        """A ``vol_…`` id is looked up by id first (then by name); anything
        else by name."""
        from . import Platinum as _Platinum
        c = client if client is not None else _Platinum()
        if is_volume_id(name_or_id):
            try:
                return cls(c, c.volumes.get(name_or_id))
            except NotFoundError:
                pass
        return cls(c, c.volumes.get_by_name(name_or_id))

    def info(self) -> Dict[str, Any]:
        """Fetch the volume row again."""
        self._row = self.client.volumes.get(self.id)
        return self._row

    def _files(self) -> None:
        if self.driver == "local":
            raise unsupported(self.label)

    def _run_step(self, step: Step) -> Any:
        v = self.client.volumes
        if step[0] == "archive":
            tar, size = build_tar(step[1])
            try:
                return v.upload_archive(self.id, "", iter_chunks(tar, size), content_length=size)
            finally:
                tar.close()
        if step[0] == "mkdir":
            return v.mkdir(self.id, step[1])
        f: _File = step[1]
        return self._upload(f, multipart=bool(step[2]))

    def _upload(self, f: _File, *, multipart: bool) -> Dict[str, Any]:
        v = self.client.volumes
        if multipart:
            source: Any = f.data if f.data is not None else (f.path if f.path is not None else f.fileobj)
            try:
                return v.upload_multipart(self.id, f.remote, source)
            except PlatinumError as e:
                if e.code != "multipart_upload_unavailable":
                    raise
        if f.data is not None:
            return v.upload(self.id, f.remote, f.data, multipart="never")
        with f.reader() as r:
            return v.upload(self.id, f.remote, iter_chunks(r, f.size), content_length=f.size, multipart="never")

    def put_file(self, src: VolumeFileSource, remote_path: str) -> Dict[str, Any]:
        """Upload one file, replacing any file at ``remote_path``. Over 64 MiB
        it goes as a resumable multipart upload on JuiceFS volumes."""
        self._files()
        remote = normalize_volume_path(remote_path)
        check_local_file(src)
        f = _resolve(remote, src)
        try:
            return self._upload(f, multipart=self.driver != "object_fuse" and f.size > MULTIPART_THRESHOLD)
        finally:
            f.close()

    def batch_upload(self, *, on_progress: Optional[ProgressCallback] = None,
                     batch_bytes: int = BATCH_BYTES) -> VolumeBatchUpload:
        """A batch of uploads; use it as a context manager (see
        :class:`VolumeBatchUpload`)."""
        return VolumeBatchUpload(self, on_progress=on_progress, batch_bytes=batch_bytes)

    def read_file(self, path: str, *, chunk_size: int = _CHUNK) -> Iterator[bytes]:
        """The file's bytes, streamed."""
        self._files()
        return self.client.volumes.download_stream(self.id, normalize_volume_path(path), chunk_size=chunk_size)

    def listdir(self, path: str = "/", *, recursive: bool = False) -> List[Dict[str, Any]]:
        """Entries of a directory ("/" = root); ``recursive`` walks
        subdirectories too, one listing per directory."""
        self._files()
        out: List[Dict[str, Any]] = []
        queue = [normalize_volume_path(path, allow_root=True)]
        while queue:
            d = queue.pop(0)
            cursor: Optional[str] = None
            while True:
                page = self.client.volumes.list_files(self.id, path=d, cursor=cursor, limit=1000)
                for e in page.get("entries", []):
                    out.append(e)
                    if recursive and e.get("type") == "directory":
                        queue.append(str(e["path"]))
                cursor = page.get("next_cursor")
                if not cursor:
                    break
        return out

    def stat(self, path: str) -> Dict[str, Any]:
        self._files()
        return self.client.volumes.stat(self.id, normalize_volume_path(path))

    def mkdir(self, path: str) -> Dict[str, Any]:
        self._files()
        return self.client.volumes.mkdir(self.id, normalize_volume_path(path))

    def remove_file(self, path: str, *, recursive: bool = False) -> Dict[str, Any]:
        """Delete a file, or a directory with ``recursive``."""
        self._files()
        return self.client.volumes.delete_file(self.id, normalize_volume_path(path), recursive=recursive)

    def copy_files(self, src_paths: Union[str, List[str]], dst_path: str) -> List[Dict[str, Any]]:
        """Copy files into the directory ``dst_path``, keeping their base
        names. One copy at a time; directories are not copied."""
        self._files()
        dst = normalize_volume_path(dst_path, allow_root=True)
        out: List[Dict[str, Any]] = []
        for src in [src_paths] if isinstance(src_paths, str) else src_paths:
            p = normalize_volume_path(src)
            out.append(self.client.volumes.copy(self.id, p, join_volume_path(dst, p.rsplit("/", 1)[-1])))
        return out
