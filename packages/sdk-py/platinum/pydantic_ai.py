"""Platinum workspace for Pydantic AI (``pydantic_ai.workspaces``).

Run a Pydantic AI agent's commands and file edits in a Platinum microVM::

    pip install "platinum-sdk[pydantic-ai]" pydantic-ai-harness

    from pydantic_ai import Agent
    from pydantic_ai_harness.coder import Coder
    from platinum.pydantic_ai import PlatinumSandbox

    sandbox = PlatinumSandbox(cpu=2, ram_mb=2048)          # PT_TOKEN / PT_API_URL
    agent = Agent("anthropic:claude-sonnet-5-5", capabilities=[sandbox, Coder()])
    result = await agent.run("Write hello.py and run it.")
    await sandbox.destroy(result.workspace.ref)            # Pydantic AI never deletes a workspace

:class:`PlatinumSandbox` is a capability whose ``get_workspace`` supplies a
:class:`PlatinumSandboxBackend`, the Platinum implementation of Pydantic AI's
``WorkspaceBackend`` protocol with ``SupportsCommands``, ``SupportsFilesystem``
and ``SupportsRealpath``. Tools that use ``ctx.workspace`` (the harness's
``Coder``, ``Shell`` and ``FileSystem``, or your own) then run in the sandbox.
The backend talks to Platinum's own API through :class:`platinum.AsyncPlatinum`:

- The sandbox is created on the first operation (``pydantic-ai-<random>``,
  ``pt-base`` unless ``template`` says otherwise), or attached by the
  ``WorkspaceRef`` a run recorded (``provider="platinum"``, ``id`` the sandbox
  id). A stopped or archived sandbox is started again, on attach and whenever
  an operation finds it stopped (``auto_stop_minutes``); a deleted one raises
  ``WorkspaceUnavailableError``. The backend never deletes the sandbox:
  :meth:`PlatinumSandbox.destroy` (or :meth:`PlatinumSandboxBackend.delete_sandbox`)
  does.
- ``run`` with a ``timeout`` up to 80 s is one ``POST /v1/sandboxes/:id/exec``,
  whose deadline the guest enforces by killing the command's process group.
  Platinum's exec holds one HTTP request and cannot wait past about 85 s, so a
  longer timeout, or none, runs as a managed process whose output is streamed.
  Commands start in ``working_dir`` (``/workspace`` by default, created on
  first use), with stdin at EOF, and a timeout raises ``WorkspaceTimeoutError``
  with the output printed before it. A cancelled command is stopped. The
  backend's ``env`` is set on the sandbox; a command's own ``env`` is passed to
  a managed process natively and to a one-request command as ``env K=V ...``
  arguments (Platinum's exec has no env field).
- File operations use the filesystem API (``GET``/``PUT /files``, ``/files/stat``,
  ``/files/list``, ``/files/mkdir``, ``DELETE /files``) and raise the builtin
  file errors. Files past one request's limit move in parts (uploads, sized to
  the limit a ``413`` states) or ranges (downloads).

The Platinum SDK is asyncio-based, so the backend refuses to run under Trio.
``import platinum`` never imports this module or ``pydantic_ai``.
"""

from __future__ import annotations

import asyncio
import errno
import logging
import math
import os
import posixpath
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Optional, TypeVar, cast

try:
    import anyio
    from pydantic_ai.capabilities import AbstractCapability, WrapRunHandler
    from pydantic_ai.exceptions import UserError
    from pydantic_ai.messages import Authority
    from pydantic_ai.tools import AgentDepsT, RunContext
    from pydantic_ai.workspaces import (
        AuthorityWorkspace,
        CommandResult,
        FileEntry,
        SupportsCommands,
        SupportsFilesystem,
        SupportsRealpath,
        Workspace,
        WorkspaceBackend,
        WorkspaceCommand,
        WorkspaceError,
        WorkspaceOutputLimitError,
        WorkspaceRef,
        WorkspaceTimeoutError,
        WorkspaceUnavailableError,
        WrapperWorkspace,
    )
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.pydantic_ai requires the optional `pydantic-ai` dependency "
        "(Python 3.11+). Install it with: pip install 'platinum-sdk[pydantic-ai]'"
    ) from _import_error

from . import (
    AuthenticationError,
    ForbiddenError,
    NotFoundError,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    ProcessEvent,
    _resource_id_segment,
)
from .aio import AsyncPlatinum, AsyncProcess, AsyncSandbox

if TYPE_CHECKING:
    from pydantic_ai.agent import AgentRunResult

__all__ = [
    "DEFAULT_WORKING_DIR",
    "PROVIDER",
    "PlatinumSandbox",
    "PlatinumSandboxBackend",
]

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: ``WorkspaceRef.provider`` of a Platinum sandbox.
PROVIDER = "platinum"
#: Where commands start, and relative paths resolve, unless ``working_dir`` says otherwise.
DEFAULT_WORKING_DIR = "/workspace"

# The longest timeout one POST /exec serves; beyond it (or without one), a managed process.
_EXEC_MAX_S = 80.0
# Client-side slack past the guest-side deadline, so the guest answers first.
_EXEC_HTTP_GRACE_S = 15.0
_PROCESS_GRACE_S = 15.0
_STREAM_MAX_SECONDS = 1800  # the server's own cap on one stream connection
# The backend's own short commands: `pwd -P`, realpath, the FIFO probe, joins, listings.
_INTERNAL_TIMEOUT_S = 30.0
# How long a cancelled or timed-out command's stop may take.
_STOP_GRACE_S = 10.0
# A read that has not answered by then may be a FIFO, which the guest would wait on forever.
_FIFO_PROBE_AFTER_S = 2.0
# Symlink entries of one listing stat-ed at once.
_LIST_STAT_CONCURRENCY = 16

# One command's output: Platinum's exec answers 413 past 16 MiB, and the managed path keeps
# the same cap. Past it a command fails with WorkspaceOutputLimitError and this much of each stream.
_MAX_OUTPUT_BYTES = 16 * 1024 * 1024
_OUTPUT_PREVIEW_CHARS = 64 * 1024
# The guest keeps the last 256 KiB of each stream of a managed process for a slow reader.
_PROCESS_RING_BYTES = 256 * 1024

# Request-size limits of the filesystem API. One PUT /files is capped by the host proxy
# (16 MiB less 4 KiB of header room on Dev; prod allows 128 MiB less 4 KiB). A deployment
# with another cap answers 413 with its `max_bytes`, and parts shrink to it.
_MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024 - 4096
_MAX_RANGE_READ_BYTES = 50 * 1024 * 1024  # GET /files?offset&limit cap per range
_SCRATCH_ROOT = "/tmp"  # upload parts, stop claims and oversized listings

# A symlink's own permission bits on Linux: `/files/list` describes entries with lstat, so
# a symlink reads as a non-directory with mode 0777 and is stat-ed to follow it.
_SYMLINK_MODE = 0o777

_TERMINAL_STATES = frozenset({"deleted", "lost"})

# Every command runs as `sh -c _LAUNCH sh <working dir> <stop claim> <argv...>`.
# Platinum's exec has no cwd, so the launcher enters the working directory (creating it), then
# runs the argv with stdin at EOF (a managed process has an open stdin pipe). A program named
# like an option (`-x`) is resolved first, because dash's and bash's `exec` would read it as one.
# With a stop claim (the one-request path), the launcher records its pid, which is also the
# command's process group (the guest starts each exec in its own group), so a cancelled call can
# kill the group; the claim is a directory made with one atomic mkdir, so a stop that arrives
# before the launch fences it off instead (exit 143, nothing runs).
_NO_WORKING_DIR = "platinum: cannot enter or create the working directory"
_NO_WORKING_DIR_EXIT = 125
_LAUNCH = (
    'd=$1 c=$2; shift 2; '
    'if [ -n "$d" ]; then { cd -- "$d" 2>/dev/null || { mkdir -p -- "$d" && cd -- "$d"; }; } '
    f'|| {{ printf "%s\\n" "{_NO_WORKING_DIR}" >&2; exit {_NO_WORKING_DIR_EXIT}; }}; fi; '
    'case $1 in '
    '-*/*) p=./$1 ;; '
    '-*) p=$(command -v -- "$1") || { printf "sh: %s: not found\\n" "$1" >&2; exit 127; } ;; '
    '*) p=$1 ;; '
    'esac; shift; '
    'if [ -z "$c" ]; then exec "$p" "$@" </dev/null; fi; '
    'if mkdir -- "$c" 2>/dev/null; then echo $$ > "$c/pid"; '
    'elif [ -d "$c" ]; then exit 143; '
    'else exec "$p" "$@" </dev/null; fi; '
    '"$p" "$@" </dev/null; s=$?; rm -rf -- "$c"; exit "$s"'
)
# Stops the command behind a claim: wins the mkdir (the launch has not started, and now never
# will), or kills the process group the launcher recorded.
_STOP = (
    'c=$1; if mkdir -- "$c" 2>/dev/null; then exit 0; fi; '
    'i=0; while [ ! -s "$c/pid" ] && [ "$i" -lt 40 ]; do sleep 0.05; i=$((i+1)); done; '
    'p=$(cat -- "$c/pid" 2>/dev/null); rm -rf -- "$c"; '
    'case $p in ""|*[!0-9]*) exit 0 ;; esac; '
    'kill -9 "-$p" 2>/dev/null; exit 0'  # dash's kill takes no `--`
)
# Joins the parts of an upload too large for one request. 120/121: a parent is not a directory /
# the target is one (mapped to NotADirectoryError / IsADirectoryError).
_JOIN_PARTS = (
    't=$1 d=$2; [ -d "$t" ] && exit 121; '
    'mkdir -p -- "$(dirname -- "$t")" 2>/dev/null || exit 120; '
    'cat -- "$d"/part-* > "$t"'
)
# A listing too large for one /files/list reply: NUL-separated `<d|f><path>` records in a file.
_LIST_TO_FILE = (
    'p=$1 f=$2; '
    'if ! [ -d "$p" ]; then [ -e "$p" ] && exit 120; exit 102; fi; '
    'find -H "$p" -mindepth 1 -maxdepth 1 -exec sh -c '
    '\'for e do if [ -d "$e" ]; then printf "d%s\\000" "$e"; else printf "f%s\\000" "$e"; fi; done\' sh {} + > "$f"'
)

_ASYNCIO_ONLY = "platinum.pydantic_ai needs the asyncio event loop: the Platinum SDK runs every request on asyncio."


# ── small helpers ─────────────────────────────────────────────────────────────


def _running_on_asyncio() -> bool:
    try:
        import sniffio
    except ImportError:  # pragma: no cover - sniffio ships with anyio < 4.12 and with trio
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return False
        return True
    try:
        return bool(sniffio.current_async_library() == "asyncio")
    except sniffio.AsyncLibraryNotFoundError:
        return False


def _require_asyncio() -> None:
    if not _running_on_asyncio():
        raise UserError(_ASYNCIO_ONLY)


def _check_ref(ref: WorkspaceRef) -> None:
    if ref.provider != PROVIDER:
        raise ValueError(f"unsupported workspace provider {ref.provider!r}; expected {PROVIDER!r}")
    # A ref can come from stored or untrusted message history: it must be one URL segment.
    try:
        _resource_id_segment(ref.id, "sandbox id")
    except PlatinumError as e:
        raise ValueError(f"invalid Platinum workspace ref id {ref.id!r}: {e}") from None


def _check_env(env: Optional[Mapping[str, str]]) -> None:
    if env is None:
        return
    for key, value in env.items():
        if type(key) is not str or type(value) is not str:
            raise TypeError("env keys and values must be strings")
        if not key or "=" in key or "\0" in key or "\0" in value:
            raise ValueError("env keys must be non-empty without `=` or NUL, and values must not contain NUL")


def _check_timeout(timeout: Optional[float]) -> None:
    if timeout is not None and (
        isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0
    ):
        raise ValueError(f"timeout must be a positive finite number or None, got {timeout!r}.")


def _command_argv(command: WorkspaceCommand, shell: bool) -> list[str]:
    """The argv for ``command``, with core's rules: a string needs ``shell=True`` and runs under
    ``/bin/sh -c``; an argv sequence runs as given."""
    if isinstance(command, str):
        if not shell:
            raise TypeError("a string command requires shell=True; pass an argv sequence otherwise")
        return ["/bin/sh", "-c", command]
    if isinstance(command, (bytes, bytearray)):
        raise TypeError("a bytes command is not supported; pass a string or argv sequence")
    if shell:
        raise TypeError("an argv sequence cannot be combined with shell=True; pass a single command string")
    if not command:
        raise TypeError("an argv sequence needs at least the program to run")
    argv = list(command)
    for argument in argv:
        if type(argument) is not str:
            raise TypeError("argv elements must be strings")
        if "\0" in argument:
            raise ValueError("argv elements must not contain NUL bytes")
    return argv


def _check_path(path: str) -> str:
    """An absolute path as the API takes it: normalized as text (as ``Workspace.resolve`` does), no NUL."""
    if type(path) is not str:
        raise TypeError(f"path must be a string, got {type(path).__name__}")
    if "\0" in path:
        raise ValueError("path must not contain NUL bytes")
    if not path.startswith("/"):
        raise ValueError(f"path must be absolute, got {path!r}")
    normalized = posixpath.normpath(path)
    return "/" + normalized.lstrip("/")  # normpath keeps a leading `//`


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def _decode(data: bytes | bytearray) -> str:
    return bytes(data).decode("utf-8", errors="replace")


def _error_text(error: PlatinumError) -> str:
    body = error.body
    detail = body.get("error") if isinstance(body, dict) else None
    return (detail if isinstance(detail, str) and detail else str(error)).lower()


def _path_error(error: PlatinumError, path: str) -> Optional[OSError]:
    """The builtin file error a filesystem API refusal describes, or None if it is not one.
    The API types some (``code``) and passes the guest's errno text through for the rest."""
    code = error.code or ""
    text = _error_text(error)

    def oserror(kind: type[OSError], number: int) -> OSError:
        return kind(number, f"{os.strerror(number)} (in the Platinum sandbox)", path)

    if code == "not_a_directory" or "not a directory" in text:
        return oserror(NotADirectoryError, errno.ENOTDIR)
    if code == "path_not_found" or "no such file or directory" in text:
        return oserror(FileNotFoundError, errno.ENOENT)
    if code == "not_a_file" or "is a directory" in text:
        return oserror(IsADirectoryError, errno.EISDIR)
    if code == "permission_denied" or "permission denied" in text or "operation not permitted" in text:
        return oserror(PermissionError, errno.EACCES)
    if "file exists" in text:
        return oserror(FileExistsError, errno.EEXIST)
    if "too many levels of symbolic links" in text:
        return oserror(OSError, errno.ELOOP)
    if code == "disk_full":
        return oserror(OSError, errno.ENOSPC)
    if code == "directory_not_empty":
        return oserror(OSError, errno.ENOTEMPTY)
    return None


def _write_limit(error: PlatinumError) -> Optional[int]:
    """The per-write byte limit a ``413 payload_too_large`` states, if any."""
    limit = error.body.get("max_bytes") if error.status == 413 and isinstance(error.body, dict) else None
    return limit if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0 else None


def _refused_before_running(error: PlatinumError) -> bool:
    """A 4xx (other than a request timeout) or a connection that never opened: the command did not start."""
    if isinstance(error, (PlatinumConnectionError, PlatinumTimeoutError)):
        return type(error.__cause__).__name__ in ("ConnectError", "ConnectTimeout")
    return 400 <= error.status < 500 and error.status != 408


def _check_create_options(create_options: Optional[Mapping[str, Any]], *, name_argument: bool = True) -> None:
    # Each refusal names what works instead. PlatinumSandbox has no `name` (`name_argument=False`): it
    # names each run's sandbox itself, so a retried create finds that run's sandbox and not another's.
    for key in ("template", "name", "cpu", "ram_mb", "disk_gb", "env", "wait_for_running", "wait_timeout_ms"):
        if not create_options or key not in create_options:
            continue
        if key in ("wait_for_running", "wait_timeout_ms"):
            raise ValueError(f"{key!r} cannot go in create_options: the sandbox is always waited for; set start_timeout")
        if key == "name" and not name_argument:
            raise ValueError(
                "'name' cannot go in create_options: PlatinumSandbox names each run's sandbox itself; "
                "label it with create_options={'metadata': {...}}"
            )
        raise ValueError(f"pass {key!r} as its own argument, not in create_options")


def _with_env(argv: list[str], env: Optional[Mapping[str, str]]) -> list[str]:
    """``argv`` with ``env`` added for one exec, which has no env of its own (``env -- K=V ... argv``)."""
    if not env:
        return argv
    return ["env", "--", *(f"{key}={value}" for key, value in env.items()), *argv]


# asyncio holds only weak references to tasks, so a detached stop needs a strong one until it ends.
_pending_stops: set[asyncio.Task[None]] = set()


async def _stop_shielded(stop: Callable[[], Awaitable[None]], *, grace: float = _STOP_GRACE_S) -> None:
    """Run ``stop`` to completion (bounded by ``grace``) even while the caller is being cancelled.

    A native task survives the caller's cancellation and the AnyIO shield keeps cancel scopes off
    the wait, as in the Pydantic AI Harness providers.
    """

    async def bounded() -> None:
        with anyio.move_on_after(grace, shield=True):
            try:
                await stop()
            except Exception as e:  # the stop must not replace the original failure
                logger.debug("Platinum: stopping a command failed: %s", e)

    task = asyncio.get_running_loop().create_task(bounded())
    _pending_stops.add(task)
    task.add_done_callback(_pending_stops.discard)
    try:
        with anyio.move_on_after(grace + 0.5, shield=True):
            await asyncio.shield(task)
    except asyncio.CancelledError:
        # A repeated native cancel: the stop task keeps running on its own; let the cancel through.
        raise


async def _run_to_completion(call: Callable[[], Awaitable[T]]) -> T:
    """Await ``call`` in a task of its own and see it finish even if the caller is cancelled meanwhile
    (a created sandbox must be recorded); the caller's cancellation is re-raised afterwards."""
    task = asyncio.ensure_future(call())
    cancelled: Optional[asyncio.CancelledError] = None
    with anyio.CancelScope(shield=True):
        while not task.done():
            try:
                await asyncio.wait([task])
            except asyncio.CancelledError as error:
                cancelled = error
    if cancelled is not None:
        if not task.cancelled():
            task.exception()  # retrieved, so asyncio does not report it as never retrieved
        raise cancelled
    return task.result()


class _Capture:
    """stdout and stderr of a streamed process, capped together at ``_MAX_OUTPUT_BYTES``."""

    def __init__(self) -> None:
        self.stdout = bytearray()
        self.stderr = bytearray()
        self.dropped = 0

    def add(self, event: ProcessEvent) -> bool:
        """Keep a chunk; False once the output is over the cap."""
        self.dropped += event.dropped
        data = event.data if isinstance(event.data, bytes) else event.data.encode("utf-8")
        (self.stdout if event.type == "stdout" else self.stderr).extend(data)
        return len(self.stdout) + len(self.stderr) <= _MAX_OUTPUT_BYTES

    def texts(self) -> tuple[str, str]:
        return _decode(self.stdout), _decode(self.stderr)

    def previews(self) -> tuple[str, str]:
        stdout, stderr = self.texts()
        return stdout[:_OUTPUT_PREVIEW_CHARS], stderr[:_OUTPUT_PREVIEW_CHARS]


class _BoundedCommands:
    """The backend's commands with a deadline, for core's shell-derived ``realpath``: unbounded, each
    of its commands would be a managed process instead of one exec request."""

    def __init__(self, backend: PlatinumSandboxBackend) -> None:
        self._backend = backend

    @property
    def ref(self) -> Optional[WorkspaceRef]:
        return self._backend.ref

    async def working_dir(self) -> str:
        return await self._backend.working_dir()

    async def run(
        self,
        command: WorkspaceCommand,
        *,
        shell: bool = False,
        env: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> CommandResult:
        return await self._backend.run(
            command, shell=shell, env=env, timeout=_INTERNAL_TIMEOUT_S if timeout is None else timeout
        )


# ── the backend ───────────────────────────────────────────────────────────────


class PlatinumSandboxBackend(WorkspaceBackend, SupportsCommands, SupportsFilesystem, SupportsRealpath):
    """A Platinum sandbox as a Pydantic AI ``WorkspaceBackend``.

    Building one does no I/O. The first operation creates a sandbox, or attaches to the one ``ref``
    names; ``get_sandbox()`` returns its :class:`platinum.AsyncSandbox` handle for what the workspace
    API has no verb for (snapshots, exposed ports, managed processes, metrics). The backend never
    deletes the sandbox; :meth:`delete_sandbox` does.

    Args:
        sandbox: A sandbox you already have; its client is used and left open.
        client: An :class:`AsyncPlatinum` to create or attach with, shared with you on one event
            loop; you close it. Without it the backend opens its own from ``token``/``api_url``
            (default ``PT_TOKEN``/``PT_API_URL``) and closes it in :meth:`aclose`.
        ref: The sandbox to attach to on first use (``provider="platinum"``).
        template: Template of a new sandbox (the API's default, ``pt-base``, when ``None``).
        name: Name of a new sandbox (``pydantic-ai-<random>`` when ``None``); unique among the
            org's active sandboxes.
        cpu, ram_mb, disk_gb: Shape of a new sandbox (the template's defaults when ``None``).
        env: Environment variables of every command: set on a new sandbox at create, and on an
            attached one when it is attached (``PATCH /env``). A command's own ``env`` is layered
            on top. Nothing is read from the host environment.
        working_dir: Absolute directory commands start in and relative paths resolve against,
            created if it is missing. ``None`` keeps the template's own (``/`` on ``pt-base``).
        create_options: More ``AsyncPlatinum.sandboxes.create`` options for a new sandbox, passed
            as they are (``region``, ``secrets``, ``network``, ``auto_stop_minutes``,
            ``metadata``, ``volumes``, ...).
        start_timeout: Seconds to wait for a created or started sandbox to be running.
        file_transfer_timeout: Seconds one filesystem request may take.
    """

    def __init__(
        self,
        *,
        sandbox: Optional[AsyncSandbox] = None,
        client: Optional[AsyncPlatinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        ref: Optional[WorkspaceRef] = None,
        template: Optional[str] = None,
        name: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        env: Optional[Mapping[str, str]] = None,
        working_dir: Optional[str] = DEFAULT_WORKING_DIR,
        create_options: Optional[Mapping[str, Any]] = None,
        start_timeout: float = 120.0,
        file_transfer_timeout: float = 600.0,
    ) -> None:
        if sandbox is not None and ref is not None:
            raise ValueError("pass either `sandbox` or `ref`, not both")
        if (client is not None or sandbox is not None) and (token is not None or api_url is not None):
            raise ValueError("pass either `client`/`sandbox` or `token`/`api_url`, not both")
        if ref is not None:
            _check_ref(ref)
        _check_env(env)
        if working_dir is not None and not posixpath.isabs(working_dir):
            raise ValueError(f"working_dir must be an absolute path or None, got {working_dir!r}")
        if start_timeout <= 0 or file_transfer_timeout <= 0:
            raise ValueError("start_timeout and file_transfer_timeout must be positive")
        _check_create_options(create_options)
        self._shared_client = sandbox._c if sandbox is not None else client
        self._token = token
        self._api_url = api_url
        self._own_client: Optional[AsyncPlatinum] = None
        self._own_loop: Optional[asyncio.AbstractEventLoop] = None
        self._template = template
        self._name = name
        self._cpu = cpu
        self._ram_mb = ram_mb
        self._disk_gb = disk_gb
        self._env = dict(env) if env else {}
        self._working_dir = posixpath.normpath(working_dir) if working_dir is not None else None
        self._create_options = dict(create_options or {})
        self._start_timeout = start_timeout
        self._file_transfer_timeout = file_transfer_timeout
        # The sandbox: its id and the API origin that serves it (a regional sandbox answers on
        # its own control plane), or the handle the caller passed in.
        self._given = sandbox
        self._sandbox_id: Optional[str] = sandbox.id if sandbox is not None else None
        self._origin: Optional[str] = None
        self._ref = WorkspaceRef(provider=PROVIDER, id=sandbox.id) if sandbox is not None else ref
        self._resolved_working_dir: Optional[str] = None
        self._lock: Optional[asyncio.Lock] = None
        self._lock_loop: Optional[asyncio.AbstractEventLoop] = None
        # Set by PlatinumSandbox for the backend it builds for a run: until that run claims it,
        # the backend's own client closes after each operation (a durable engine builds one per call).
        self._close_after_operation = False
        self._operations = 0

    # ── identity and lifecycle ────────────────────────────────────────────

    @property
    def ref(self) -> Optional[WorkspaceRef]:
        """The sandbox's identity: ``None`` until a new one is created, then set for good."""
        return self._ref

    def _client(self) -> AsyncPlatinum:
        """The API client for this event loop."""
        if self._shared_client is not None:
            return self._shared_client
        loop = asyncio.get_running_loop()
        if self._own_client is None or self._own_loop is not loop:
            # A client opened on another loop cannot be used (or closed) from this one.
            try:
                self._own_client = AsyncPlatinum(token=self._token, api_url=self._api_url)
            except ValueError as e:
                raise WorkspaceUnavailableError(
                    "No Platinum API token: set PT_TOKEN, or pass `token=` or a configured `client=`."
                ) from e
            self._own_loop = loop
        return self._own_client

    def _handle(self) -> AsyncSandbox:
        if self._given is not None:
            return self._given
        assert self._sandbox_id is not None
        client = self._client()
        return AsyncSandbox(client._for_origin(self._origin), self._sandbox_id)

    async def get_sandbox(self) -> AsyncSandbox:
        """The :class:`platinum.AsyncSandbox`, created or attached to on first use.

        Attaching by ``ref`` to a sandbox that no longer exists raises
        ``WorkspaceUnavailableError``; it never creates a replacement.
        """
        _require_asyncio()
        if self._sandbox_id is None:
            loop = asyncio.get_running_loop()
            if self._lock is None or self._lock_loop is not loop:
                self._lock, self._lock_loop = asyncio.Lock(), loop
            async with self._lock:  # concurrent first operations share one sandbox
                if self._sandbox_id is None:
                    if self._ref is not None:
                        await self._attach(self._ref.id)
                    else:
                        # Finished even if the caller is cancelled, so a created sandbox is recorded.
                        await _run_to_completion(self._create)
        return self._handle()

    async def _create(self) -> None:
        client = self._client()
        name = self._name or f"pydantic-ai-{uuid.uuid4().hex[:12]}"
        self._name = name  # kept, so a retry after a lost reply finds the sandbox instead of making another
        options: dict[str, Any] = {
            key: value
            for key, value in (
                ("template", self._template),
                ("cpu", self._cpu),
                ("ram_mb", self._ram_mb),
                ("disk_gb", self._disk_gb),
                ("env", self._env or None),
            )
            if value is not None
        }
        options.update(self._create_options)
        try:
            sandbox = await client.sandboxes.create(
                name=name, wait_for_running=True, wait_timeout_ms=int(self._start_timeout * 1000), **options
            )
        except PlatinumError as e:
            created = e.body.get("id") if isinstance(e.body, dict) else None
            if e.status == 0 and isinstance(created, str) and created.startswith("sbx_"):
                # The create succeeded and the wait for `running` did not: the body is the record.
                self._record(created, e.body.get("api_url"))
                if e.code == "terminal_state":
                    raise WorkspaceUnavailableError(
                        f"The Platinum sandbox {created} failed to start ({e}). Delete it with "
                        "`PlatinumSandbox.destroy(ref)`."
                    ) from e
                raise TimeoutError(f"The Platinum sandbox {created} was not running after {self._start_timeout:g} s") from e
            if isinstance(e, (PlatinumTimeoutError, PlatinumConnectionError)) or e.code == "name_taken":
                # The reply was lost, or an earlier attempt's sandbox holds the name: find it.
                found = await self._find_by_name(client, name)
                if found is not None:
                    self._record(found["id"], found.get("api_url"))
                    logger.info("Found Platinum sandbox %s (%s) after %s", found["id"], name, e.code)
                    await self._ensure_running(self._handle(), found.get("state"))
                    return
            raise self._refusal(e, "Could not create a Platinum sandbox") from e
        self._record(sandbox.id, sandbox._c.api_url)
        logger.info("Created Platinum sandbox %s (%s)", sandbox.id, name)

    @staticmethod
    async def _find_by_name(client: AsyncPlatinum, name: str) -> Optional[dict[str, Any]]:
        try:
            page = await client.sandboxes.list(limit=100)
        except PlatinumError:
            return None
        rows = page.get("rows") if isinstance(page, dict) else None
        for row in rows or []:
            if isinstance(row, dict) and row.get("name") == name and isinstance(row.get("id"), str):
                state = row.get("state")
                if not (isinstance(state, str) and (state in _TERMINAL_STATES or state.startswith("failed"))):
                    return row
        return None

    def _record(self, sandbox_id: str, origin: object) -> None:
        self._sandbox_id = sandbox_id
        self._origin = origin if isinstance(origin, str) and origin else None
        self._ref = WorkspaceRef(provider=PROVIDER, id=sandbox_id)

    async def _attach(self, sandbox_id: str) -> None:
        client = self._client()
        try:
            info = await client.sandboxes.get(sandbox_id)
        except NotFoundError as e:
            raise WorkspaceUnavailableError(self._gone_message(sandbox_id)) from e
        except PlatinumError as e:
            raise self._refusal(e, f"Could not attach to Platinum sandbox {sandbox_id}") from e
        state = info.get("state")
        if isinstance(state, str) and (state in _TERMINAL_STATES or state.startswith("failed")):
            raise WorkspaceUnavailableError(self._gone_message(sandbox_id, state))
        self._record(sandbox_id, info.get("api_url"))
        handle = self._handle()
        await self._ensure_running(handle, state)
        if self._env:
            await handle.set_env(dict(self._env))

    async def _ensure_running(self, handle: AsyncSandbox, state: object) -> None:
        if state == "running":
            return
        wait_ms = int(self._start_timeout * 1000)
        if state in ("pending", "provisioning", "starting", "restoring", "resuming"):
            await handle.wait_state("running", timeout=self._start_timeout)
            return
        logger.info("Platinum sandbox %s is %s; starting it", handle.id, state)
        await handle.start(wait_for_running=True, wait_timeout_ms=wait_ms)

    @staticmethod
    def _gone_message(sandbox_id: str, state: Optional[str] = None) -> str:
        why = f"it is {state}" if state else "it was deleted, or never existed in this org"
        return (
            f"The Platinum sandbox {sandbox_id!r} is no longer available: {why}. "
            "Pass `workspace='new'` to start a fresh sandbox."
        )

    def _refusal(self, error: PlatinumError, context: str) -> Exception:
        """A create/attach failure: rejected credentials and refused requests end the run, transient
        failures (429, 5xx, transport) propagate for a durable engine to retry."""
        if isinstance(error, (AuthenticationError, ForbiddenError)):
            return WorkspaceUnavailableError(
                f"{context}: Platinum refused the API token ({error.status} {error.code or ''}). "
                "Check PT_TOKEN (or `token=`) and its scopes."
            )
        if 400 <= error.status < 500 and error.status not in (408, 409, 429):
            return WorkspaceUnavailableError(f"{context}: {error}")
        return error

    async def _translate(self, error: PlatinumError, path: Optional[str] = None) -> Exception:
        """Map an operation's PlatinumError onto the protocol's typed failures, or return it unchanged
        (a transient failure, for a durable engine to retry)."""
        sid = self._sandbox_id or "?"
        if error.code == "sandbox_not_found":
            return WorkspaceUnavailableError(self._gone_message(sid))
        if isinstance(error, (AuthenticationError, ForbiddenError)):
            return self._refusal(error, f"Platinum sandbox {sid}")
        if path is not None and 400 <= error.status < 500:
            mapped = _path_error(error, path)
            if mapped is not None:
                return mapped
            if error.status == 400:
                return ValueError(f"{path!r}: {error}")
        if error.status == 0 or error.status >= 500:
            # The sandbox may have been deleted under the operation: ask before calling it transient.
            gone = await self._gone()
            if gone is not None:
                return WorkspaceUnavailableError(self._gone_message(sid, gone or None))
            return error
        if 400 <= error.status < 500 and error.status not in (408, 429):
            return WorkspaceError(f"Platinum sandbox {sid}: {error}")
        return error

    async def _gone(self) -> Optional[str]:
        """The state of a sandbox that can never run again ('' when it is not found), else None.
        A probe that fails counts as alive, so the original error propagates."""
        if self._sandbox_id is None:
            return None
        try:
            info = await self._handle().refresh()
        except NotFoundError:
            return ""
        except Exception:
            return None
        state = info.get("state")
        if isinstance(state, str) and (state in _TERMINAL_STATES or state.startswith("failed")):
            return state
        return None

    async def _call(self, operation: Callable[[AsyncSandbox], Awaitable[T]], *, path: Optional[str] = None) -> T:
        """Run ``operation`` on the sandbox, translating its errors. A sandbox that is not running
        (``auto_stop_minutes``, or a stop from elsewhere) is started and the operation run once more:
        that refusal means nothing ran."""
        self._operations += 1
        try:
            handle = await self.get_sandbox()
            try:
                try:
                    return await operation(handle)
                except PlatinumError as e:
                    if e.code != "sandbox_not_running":
                        raise
                    await self._ensure_running(handle, "stopped")
                return await operation(handle)
            except PlatinumError as e:
                translated = await self._translate(e, path)
                if translated is e:
                    raise
                raise translated from e
        finally:
            self._operations -= 1
            if self._operations == 0 and self._close_after_operation:
                await self.aclose()

    async def delete_sandbox(self) -> None:
        """Delete the sandbox (one that is already gone is not an error). Nothing is created for it."""
        if self._sandbox_id is None:
            return
        try:
            await self._handle().delete()
        except NotFoundError:
            pass

    async def aclose(self) -> None:
        """Close the API client this backend opened for itself; the sandbox keeps running, and a later
        operation opens a new client. A ``client=`` or ``sandbox=`` you passed is left alone."""
        client, self._own_client, self._own_loop = self._own_client, None, None
        if client is not None:
            try:
                await client.aclose()
            except Exception as e:  # pragma: no cover - closing a client on its own loop does not fail
                logger.debug("Platinum: closing the API client failed: %s", e)

    async def __aenter__(self) -> PlatinumSandboxBackend:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    # ── commands ──────────────────────────────────────────────────────────

    async def working_dir(self) -> str:
        """The canonical directory commands start in (``pwd -P`` there), probed once."""
        if self._resolved_working_dir is None:
            result = await self.run(["pwd", "-P"], timeout=_INTERNAL_TIMEOUT_S)
            printed = result.stdout.removesuffix("\n")
            if result.exit_code != 0 or not posixpath.isabs(printed):
                raise WorkspaceError(
                    f"Could not determine the working directory of Platinum sandbox {self._sandbox_id}: "
                    f"`pwd -P` exited {result.exit_code} and printed {result.stdout!r} {result.stderr!r}."
                )
            self._resolved_working_dir = printed
        return self._resolved_working_dir

    async def run(
        self,
        command: WorkspaceCommand,
        *,
        shell: bool = False,
        env: Optional[Mapping[str, str]] = None,
        timeout: Optional[float] = None,
    ) -> CommandResult:
        """Run a command in ``working_dir`` with stdin at EOF and wait for it.

        A timeout up to 80 s is one exec request; a longer one, or none, a managed process. A
        non-zero exit is a result; a timeout raises ``WorkspaceTimeoutError`` with the output so far.
        """
        argv = _command_argv(command, shell)
        _check_timeout(timeout)
        _check_env(env)
        if timeout is not None and timeout <= _EXEC_MAX_S:
            return await self._call(lambda handle: self._exec(handle, argv, env, timeout))
        return await self._call(lambda handle: self._process(handle, argv, env, timeout))

    def _launch(self, argv: list[str], claim: str) -> list[str]:
        return ["sh", "-c", _LAUNCH, "sh", self._working_dir or "", claim, *argv]

    def _result(self, exit_code: int, stdout: str, stderr: str) -> CommandResult:
        if exit_code == _NO_WORKING_DIR_EXIT and not stdout and stderr.endswith(_NO_WORKING_DIR + "\n"):
            raise WorkspaceError(
                f"working_dir {self._working_dir!r} cannot be entered or created in Platinum sandbox "
                f"{self._sandbox_id}: {stderr.strip()}"
            )
        return CommandResult(exit_code=exit_code, stdout=stdout, stderr=stderr)

    async def _exec(
        self, handle: AsyncSandbox, argv: list[str], env: Optional[Mapping[str, str]], timeout: float
    ) -> CommandResult:
        """One ``POST /exec``; the guest kills the command's group at ``timeout``."""
        claim = f"{_SCRATCH_ROOT}/.pydantic-ai-run-{uuid.uuid4().hex}"
        cmd = self._launch(_with_env(argv, env), claim)
        timeout_ms = max(1, math.ceil(timeout * 1000))
        sid = _resource_id_segment(handle.id, "sandbox id")
        try:
            response = await handle._c.request(
                "POST", f"/v1/sandboxes/{sid}/exec", json={"cmd": cmd, "timeout_ms": timeout_ms},
                timeout=timeout + _EXEC_HTTP_GRACE_S,
            )
        except BaseException as error:
            if isinstance(error, PlatinumError) and error.status == 413 and error.code == "output_too_large":
                # The command ran and finished; its output was over the reply cap and is gone.
                raise WorkspaceOutputLimitError(
                    "The command's output was over Platinum's 16 MiB limit for one command and was "
                    "discarded; redirect it to a file and read part of it instead",
                    limit=_MAX_OUTPUT_BYTES,
                ) from error
            if isinstance(error, PlatinumError) and _refused_before_running(error):
                raise
            # Cancelled, or no answer: the command may still be running.
            await _stop_shielded(lambda: self._stop(handle, claim))
            if isinstance(error, PlatinumTimeoutError):
                raise WorkspaceTimeoutError(
                    f"Command timed out after {timeout:g} seconds (the sandbox did not answer)"
                ) from error
            raise
        result = response.get("result") if isinstance(response, dict) else None
        if not isinstance(result, dict):
            raise WorkspaceError(f"Platinum sandbox {handle.id}: malformed exec response")
        stdout, stderr = _text(result.get("stdout")), _text(result.get("stderr"))
        if result.get("timed_out") is True:
            await _stop_shielded(lambda: self._stop(handle, claim))  # removes the claim
            applied = response.get("timeout_ms")
            clamp = (f" (the API applied {applied} ms, what was left of its request budget)"
                     if response.get("timeout_ms_clamped") and isinstance(applied, int) else "")
            raise WorkspaceTimeoutError(f"Command timed out after {timeout:g} seconds{clamp}", stdout=stdout, stderr=stderr)
        exit_code = result.get("exit_code")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool):
            exit_code = 0 if result.get("ok") is not False else 1
        error_text = result.get("error")
        if result.get("ok") is False and isinstance(error_text, str) and error_text and not stderr:
            stderr = error_text  # the guest could not start the launcher at all
        return self._result(exit_code, stdout, stderr)

    async def _stop(self, handle: AsyncSandbox, claim: str) -> None:
        sid = _resource_id_segment(handle.id, "sandbox id")
        await handle._c.request(
            "POST", f"/v1/sandboxes/{sid}/exec",
            json={"cmd": ["sh", "-c", _STOP, "sh", claim], "timeout_ms": int(_STOP_GRACE_S * 1000)},
            timeout=_STOP_GRACE_S,
        )

    async def _process(
        self, handle: AsyncSandbox, argv: list[str], env: Optional[Mapping[str, str]], timeout: Optional[float]
    ) -> CommandResult:
        """A managed process (env passed natively), its output streamed until it exits. ``timeout`` is
        armed in the guest, with a client deadline behind it."""
        guest_ms = max(1, math.ceil(timeout * 1000)) if timeout is not None else None
        process = await handle.process.start(self._launch(argv, ""), env=dict(env) if env else None, timeout_ms=guest_ms)
        capture = _Capture()
        exit_event: Optional[ProcessEvent] = None
        overflow = False
        max_seconds = min(_STREAM_MAX_SECONDS, int(timeout + _PROCESS_GRACE_S)) if timeout is not None else _STREAM_MAX_SECONDS
        try:
            with anyio.move_on_after(timeout + _PROCESS_GRACE_S if timeout is not None else None) as deadline:
                stream = cast(
                    "AsyncGenerator[ProcessEvent, None]",
                    process.stream(encoding="base64", max_seconds=max(1, max_seconds)),
                )
                try:
                    async for event in stream:
                        if event.type in ("stdout", "stderr"):
                            if not capture.add(event):
                                overflow = True
                                break
                        elif event.type == "exit":
                            exit_event = event
                            break
                finally:
                    await stream.aclose()
        except BaseException:
            # Cancelled, or the stream failed: do not leave the command running.
            await _stop_shielded(lambda: self._kill(process))
            raise
        if overflow:
            await _stop_shielded(lambda: self._kill(process))
            stdout, stderr = capture.previews()
            raise WorkspaceOutputLimitError(
                "The command's output exceeded the 16 MiB limit; redirect it to a file and read part of it instead",
                limit=_MAX_OUTPUT_BYTES, stdout=stdout, stderr=stderr,
            )
        if exit_event is None:
            await _stop_shielded(lambda: self._kill(process))
            stdout, stderr = capture.texts()
            if deadline.cancelled_caught:
                assert timeout is not None
                raise WorkspaceTimeoutError(f"Command timed out after {timeout:g} seconds", stdout=stdout, stderr=stderr)
            raise PlatinumError(0, None, f"process {process.handle}: output stream ended without an exit", "stream_ended")
        stdout, stderr = capture.texts()
        if exit_event.timed_out:
            assert timeout is not None
            raise WorkspaceTimeoutError(f"Command timed out after {timeout:g} seconds", stdout=stdout, stderr=stderr)
        if capture.dropped:
            raise WorkspaceOutputLimitError(
                f"{capture.dropped} bytes of the command's output were lost before they could be read (the sandbox "
                "keeps the last 256 KiB of each stream of a running command); redirect it to a file instead",
                limit=_PROCESS_RING_BYTES, stdout=stdout[:_OUTPUT_PREVIEW_CHARS], stderr=stderr[:_OUTPUT_PREVIEW_CHARS],
            )
        exit_code = exit_event.exit_code
        if exit_event.exit_signal:
            exit_code = 128 + exit_event.exit_signal  # as `sh` reports a signal death
        elif exit_code is None or exit_code < 0:
            exit_code = await self._final_exit_code(process)
        return self._result(exit_code, stdout, stderr)

    @staticmethod
    async def _final_exit_code(process: AsyncProcess) -> int:
        try:
            await process.refresh()
        except PlatinumError:
            return -1
        if process.exit_signal:
            return 128 + process.exit_signal
        return process.exit_code if process.exit_code is not None else -1

    @staticmethod
    async def _kill(process: AsyncProcess) -> None:
        await process.kill()

    async def _internal(self, argv: list[str], timeout: float = _INTERNAL_TIMEOUT_S) -> CommandResult:
        return await self.run(argv, timeout=timeout)

    async def realpath(self, path: str) -> str:
        """Follow every symlink in ``path`` like ``os.path.realpath(strict=False)``: core's shell
        resolution, run as one exec request."""
        _check_path(path)  # validated, but not normalized: `link/..` climbs from the link's target
        return await Workspace(_BoundedCommands(self)).realpath(path)

    # ── files ─────────────────────────────────────────────────────────────

    async def read_bytes(self, path: str) -> bytes:
        path = _check_path(path)
        return await self._call(lambda handle: self._read_guarded(handle, path), path=path)

    async def _read_guarded(self, handle: AsyncSandbox, path: str) -> bytes:
        """The read, unless the path is a FIFO: the guest's open of a FIFO waits for a writer that
        may never come, so a read that has not answered soon is checked with ``[ -p ]``."""
        task = asyncio.ensure_future(self._read(handle, path))
        try:
            done, _ = await asyncio.wait([task], timeout=_FIFO_PROBE_AFTER_S)
            if not done:
                try:
                    probe: Optional[CommandResult] = await self._internal(["test", "-p", path])
                except Exception as e:  # the read itself reports a sandbox that is gone
                    logger.debug("Platinum sandbox %s: FIFO probe of %s failed: %s", handle.id, path, e)
                    probe = None
                if probe is not None and probe.exit_code == 0:
                    raise OSError(errno.EINVAL, "reading a FIFO is not supported (in the Platinum sandbox)", path)
            return await task
        finally:
            if not task.done():
                task.cancel()
                await asyncio.wait([task])
            elif not task.cancelled():
                task.exception()

    async def _read(self, handle: AsyncSandbox, path: str) -> bytes:
        try:
            return bytes(await handle.files.read(path, timeout=self._file_transfer_timeout))
        except PlatinumError as e:
            if not (e.status == 413 and e.code == "file_too_large"):
                raise
        # Past one read's limit: ranged reads until EOF.
        sid = _resource_id_segment(handle.id, "sandbox id")
        out = bytearray()
        while True:
            response = await handle._c.request(
                "GET", f"/v1/sandboxes/{sid}/files",
                query={"path": path, "offset": len(out), "limit": _MAX_RANGE_READ_BYTES},
                raw_response=True, timeout=self._file_transfer_timeout,
            )
            chunk = response.content
            out.extend(chunk)
            if response.headers.get("x-pt-eof") == "true" or len(chunk) < _MAX_RANGE_READ_BYTES:
                return bytes(out)

    async def write_bytes(self, path: str, data: bytes) -> None:
        path = _check_path(path)
        payload = bytes(data)
        await self._call(lambda handle: self._write(handle, path, payload), path=path)

    async def _write(self, handle: AsyncSandbox, path: str, data: bytes) -> None:
        """One PUT (it creates parents and writes through a symlink); past one request's limit, parts
        joined in the guest."""
        part_size = _MAX_UPLOAD_PART_BYTES
        if len(data) <= part_size:
            try:
                await handle.files.write(path, data, timeout=self._file_transfer_timeout)
                return
            except PlatinumError as e:
                limit = _write_limit(e)
                if limit is None or limit >= len(data):
                    raise
                part_size = limit
        parts_dir = f"{_SCRATCH_ROOT}/.pydantic-ai-upload-{uuid.uuid4().hex}"
        try:
            offset = index = 0
            while offset < len(data):
                chunk = data[offset : offset + part_size]
                try:
                    await handle.files.write(f"{parts_dir}/part-{index:06d}", chunk, timeout=self._file_transfer_timeout)
                except PlatinumError as e:
                    limit = _write_limit(e)  # a deployment with a lower per-write cap says so
                    if limit is None or limit >= len(chunk):
                        raise
                    part_size = limit
                    continue
                offset += len(chunk)
                index += 1
            result = await self._internal(["sh", "-c", _JOIN_PARTS, "sh", path, parts_dir], self._file_transfer_timeout)
            if result.exit_code == 121:
                raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), path)
            if result.exit_code == 120:
                raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), path)
            if result.exit_code != 0:
                raise WorkspaceError(f"joining the uploaded parts of {path!r} failed: {result.stderr.strip()[:500]}")
        finally:
            with anyio.move_on_after(_INTERNAL_TIMEOUT_S, shield=True):
                try:
                    await handle.files.delete(parts_dir, recurse=True)
                except PlatinumError as e:
                    logger.debug("Platinum sandbox %s: removing %s failed: %s", handle.id, parts_dir, e)

    async def stat(self, path: str) -> FileEntry:
        path = _check_path(path)
        info = await self._call(lambda handle: handle.files.stat(path), path=path)
        is_dir = bool(info.get("is_dir"))
        size = info.get("size")
        return FileEntry(
            name=posixpath.basename(path),
            path=path,
            is_dir=is_dir,
            size=None if is_dir or not isinstance(size, int) else size,
        )

    async def list_dir(self, path: str) -> Sequence[FileEntry]:
        path = _check_path(path)
        return await self._call(lambda handle: self._list(handle, path), path=path)

    async def _list(self, handle: AsyncSandbox, path: str) -> list[FileEntry]:
        try:
            raw = await handle.files.list(path)
        except PlatinumError as e:
            if e.status == 413:  # list_too_large: over one reply's cap
                return await self._list_large(handle, path)
            raise
        entries: list[Optional[FileEntry]] = [None] * len(raw)
        limit = asyncio.Semaphore(_LIST_STAT_CONCURRENCY)

        async def entry(index: int, item: dict[str, Any]) -> None:
            name = item.get("name")
            if not isinstance(name, str) or not name:
                return
            full = posixpath.join(path, name)
            is_dir = bool(item.get("is_dir"))
            size = item.get("size")
            if not is_dir and item.get("mode") == _SYMLINK_MODE:
                # Perhaps a symlink (lstat): follow it, as the protocol asks. One that leads nowhere
                # (dangling, a loop) reads as a file of unknown size.
                async with limit:
                    try:
                        target = await handle.files.stat(full)
                    except PlatinumError:
                        target = None
                is_dir = bool(target and target.get("is_dir"))
                size = target.get("size") if target else None
            entries[index] = FileEntry(
                name=name, path=full, is_dir=is_dir, size=None if is_dir or not isinstance(size, int) else size
            )

        await asyncio.gather(*(entry(i, item) for i, item in enumerate(raw) if isinstance(item, dict)))
        return sorted((e for e in entries if e is not None), key=lambda e: e.name)

    async def _list_large(self, handle: AsyncSandbox, path: str) -> list[FileEntry]:
        listing = f"{_SCRATCH_ROOT}/.pydantic-ai-list-{uuid.uuid4().hex}"
        try:
            result = await self._internal(["sh", "-c", _LIST_TO_FILE, "sh", path, listing], _EXEC_MAX_S)
            if result.exit_code == 102:
                raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), path)
            if result.exit_code == 120:
                raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), path)
            if result.exit_code != 0:
                raise WorkspaceError(f"listing {path!r} failed: {result.stderr.strip()[:500]}")
            data = await self._read(handle, listing)
        finally:
            with anyio.move_on_after(_INTERNAL_TIMEOUT_S, shield=True):
                try:
                    await handle.files.delete(listing)
                except PlatinumError:
                    pass
        records = data.decode("utf-8", errors="surrogateescape").split("\0")
        return sorted(
            (
                FileEntry(name=posixpath.basename(r[1:]), path=r[1:], is_dir=r[0] == "d", size=None)
                for r in records
                if len(r) > 1
            ),
            key=lambda e: e.name,
        )

    async def make_dir(self, path: str) -> None:
        path = _check_path(path)
        await self._call(lambda handle: self._mkdir(handle, path), path=path)

    async def _mkdir(self, handle: AsyncSandbox, path: str) -> None:
        try:
            await handle.files.mkdir(path)
        except PlatinumError as e:
            if e.code != "not_a_directory":
                raise
            # The API says the same for a file at the path and one among its parents.
            try:
                info = await handle.files.stat(path)
            except PlatinumError:
                raise e from None
            if not info.get("is_dir"):
                raise FileExistsError(errno.EEXIST, f"{os.strerror(errno.EEXIST)} (in the Platinum sandbox)", path) from e
            raise

    async def remove(self, path: str) -> None:
        """Remove a file, a symlink (itself), or a directory and everything in it. Refuses the working
        directory and its ancestors with ``ValueError``."""
        path = _check_path(path)
        root = await self.working_dir()
        # The leaf stays unresolved: removing a link removes only the link.
        parent = await self.realpath(posixpath.dirname(path))
        target = posixpath.normpath(posixpath.join(parent, posixpath.basename(path)))
        if root == target or root.startswith(target.rstrip("/") + "/"):
            raise ValueError(f"cannot remove the workspace root or its ancestor: {path!r}")
        await self._call(lambda handle: self._remove(handle, path), path=path)

    @staticmethod
    async def _remove(handle: AsyncSandbox, path: str) -> None:
        # Without `recurse` first: the API's recursive delete succeeds on a missing path, which the
        # protocol reports as FileNotFoundError.
        try:
            await handle.files.delete(path)
        except PlatinumError as e:
            if e.code != "directory_not_empty":
                raise
            await handle.files.delete(path, recurse=True)

    async def exists(self, path: str) -> bool:
        try:
            await self.stat(path)
        except (FileNotFoundError, NotADirectoryError):
            return False
        except OSError as e:
            if e.errno == errno.ELOOP:
                return False
            raise
        return True


# ── the capability ────────────────────────────────────────────────────────────


@dataclass(kw_only=True)
class PlatinumSandbox(AbstractCapability[AgentDepsT]):
    """Supply a Platinum sandbox as the run's workspace.

    A run with no reference creates a sandbox on first use; a ``WorkspaceRef`` from the message
    history or ``workspace=`` attaches to that one (starting it if it is stopped). Ending a run does
    not delete the sandbox: :meth:`destroy` does, or ``auto_stop_minutes`` in ``create_options``
    stops an idle one. This capability supplies the workspace only: compose it with capabilities
    that use it, such as the harness's ``Coder``, ``Shell`` or ``FileSystem``.
    """

    client: Optional[AsyncPlatinum] = field(default=None, repr=False)
    """An :class:`AsyncPlatinum` to share across runs on one event loop; you close it. When ``None``,
    each run opens one from ``token``/``api_url`` (``PT_TOKEN``/``PT_API_URL``) and closes it when it ends."""

    token: Optional[str] = field(default=None, repr=False)
    """The API key; ``PT_TOKEN`` when ``None``. A spec cannot set it."""

    api_url: Optional[str] = None
    """The API origin; ``PT_API_URL`` (or ``https://api.platinum.dev``) when ``None``."""

    template: Optional[str] = None
    """Template of a new sandbox; ``pt-base`` when ``None``."""

    cpu: Optional[int] = None
    ram_mb: Optional[int] = None
    disk_gb: Optional[int] = None

    working_dir: Optional[str] = DEFAULT_WORKING_DIR
    """Absolute directory commands start in and relative paths resolve against, created on first use;
    ``None`` keeps the template's own (``/`` on ``pt-base``)."""

    env: Optional[Mapping[str, str]] = field(default=None, repr=False)
    """Environment variables of every command, set on the sandbox; nothing is read from the host.
    The agent's commands can read them: for API keys, attach org secrets with
    ``create_options={"secrets": [...]}``, which the sandbox spends without holding them."""

    create_options: Optional[Mapping[str, Any]] = field(default=None, repr=False)
    """More ``sandboxes.create`` options for a new sandbox (``region``, ``secrets``, ``network``,
    ``auto_stop_minutes``, ``metadata``, ``volumes``, ...)."""

    start_timeout: float = 120.0
    """Seconds to wait for a created or started sandbox to be running."""

    authority: Authority = "operator"
    """The authority of the sandbox's files: ``'none'`` for files nobody on the application's side
    wrote (a cloned third-party repository), ``'user'`` for the user's own. Anything below
    ``'operator'`` wraps the workspace in an ``AuthorityWorkspace``."""

    path_authority: Optional[Mapping[str, Authority]] = None
    """Levels for some sandbox paths, overriding ``authority`` under them; ``~`` is not expanded."""

    def __post_init__(self) -> None:
        if self.defer_loading:
            raise UserError(
                "`PlatinumSandbox` does not support `defer_loading=True`: "
                "the workspace is selected before deferred capabilities load."
            )
        if self.client is not None and (self.token is not None or self.api_url is not None):
            raise UserError("pass either `client` or `token`/`api_url`, not both")
        if self.working_dir is not None and not posixpath.isabs(self.working_dir):
            raise UserError(f"working_dir must be an absolute path or None, got {self.working_dir!r}.")
        for path in self.path_authority or ():
            if path.startswith("~"):
                raise UserError(f"`path_authority` paths are sandbox paths, so `~` is not expanded: got {path!r}.")
        try:
            _check_env(self.env)
            _check_create_options(self.create_options, name_argument=False)
        except (TypeError, ValueError) as e:
            raise UserError(str(e) if self.env is None else f"`env` or `create_options`: {e}") from None

    @classmethod
    def from_spec(
        cls,
        *,
        id: Optional[str] = None,
        description: Optional[str] = None,
        defer_loading: bool = False,
        api_url: Optional[str] = None,
        template: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        working_dir: Optional[str] = DEFAULT_WORKING_DIR,
        env: Optional[Mapping[str, str]] = None,
        start_timeout: float = 120.0,
        authority: Authority = "operator",
        path_authority: Optional[Mapping[str, Authority]] = None,
    ) -> PlatinumSandbox[Any]:
        """Build from an agent spec, with the fields a spec can express (not ``client`` or ``token``)."""
        return cls(
            id=id, description=description, defer_loading=defer_loading, api_url=api_url, template=template,
            cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb, working_dir=working_dir, env=env,
            start_timeout=start_timeout, authority=authority, path_authority=path_authority,
        )

    def _new_backend(self, ref: Optional[WorkspaceRef], run_id: Optional[str]) -> _RunBackend:
        return _RunBackend(
            run_id=run_id, client=self.client, token=self.token, api_url=self.api_url, ref=ref,
            template=self.template, cpu=self.cpu, ram_mb=self.ram_mb, disk_gb=self.disk_gb, env=self.env,
            working_dir=self.working_dir, create_options=self.create_options, start_timeout=self.start_timeout,
        )

    def backend(self, ref: WorkspaceRef) -> PlatinumSandboxBackend:
        """A backend that attaches to ``ref`` on first use (you close it with ``aclose()``)."""
        _check_ref(ref)
        backend = self._new_backend(ref, None)
        backend._close_after_operation = False
        return backend

    def get_workspace(self, ctx: RunContext[AgentDepsT], *, ref: Optional[WorkspaceRef]) -> Optional[WorkspaceBackend]:
        """The backend for this run (no I/O: it creates or attaches on first use), in an
        ``AuthorityWorkspace`` when ``authority`` or ``path_authority`` asks for one."""
        if ref is not None:
            if ref.provider != PROVIDER:
                return None
            _check_ref(ref)
        backend: WorkspaceBackend = self._new_backend(ref, ctx.run_id)
        if self.authority != "operator" or self.path_authority:
            backend = AuthorityWorkspace(Workspace(backend), authority=self.authority, path_authority=self.path_authority)
        return backend

    async def wrap_run(self, ctx: RunContext[AgentDepsT], *, handler: WrapRunHandler) -> AgentRunResult[Any]:
        # Only the backend this run built: one passed in as `workspace=` belongs to another run.
        backend = _innermost_backend(ctx.workspace)
        owned = backend if isinstance(backend, _RunBackend) and backend.run_id == ctx.run_id else None
        if owned is not None:
            owned._close_after_operation = False  # one client for the whole run
        try:
            return await handler()
        finally:
            if owned is not None:
                # `result.workspace` outlives the run: a later operation opens a client of its own.
                owned._close_after_operation = True
                await owned.aclose()

    async def destroy(self, ref: WorkspaceRef) -> None:
        """Delete the sandbox ``ref`` names, without starting it. One that is already gone returns quietly."""
        _check_ref(ref)
        _require_asyncio()
        try:
            client = self.client or AsyncPlatinum(token=self.token, api_url=self.api_url)
        except ValueError as e:
            raise WorkspaceUnavailableError("No Platinum API token: set PT_TOKEN, or pass `token=` or `client=`.") from e
        try:
            await client.sandboxes.delete(ref.id)
        except NotFoundError:
            pass
        finally:
            if client is not self.client:
                await client.aclose()


def _innermost_backend(workspace: Workspace) -> Optional[WorkspaceBackend]:
    """The backend under ``workspace``'s wrappers, unwrapped through ``wrapped`` where it can be (a
    durable workspace refuses ``backend`` in workflow code); None when it cannot be reached."""
    current: WorkspaceBackend = workspace
    try:
        while isinstance(current, Workspace):
            current = current.wrapped if isinstance(current, WrapperWorkspace) else current.backend
    except Exception:
        return None
    return current


class _RunBackend(PlatinumSandboxBackend):
    """The backend :class:`PlatinumSandbox` builds for one run. Until the run claims it, its own client
    closes after each operation, because a durable engine builds one backend per workspace call."""

    def __init__(self, *, run_id: Optional[str], **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.run_id = run_id
        self._close_after_operation = True
