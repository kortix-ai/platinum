"""Platinum sandboxes for Google's Agent Development Kit (ADK, ``google-adk``).

Give an ADK agent a Platinum microVM to run code, shell commands and file operations in::

    pip install "platinum-sdk[adk]"

    from google.adk.agents import Agent
    from platinum.adk import PlatinumPlugin

    plugin = PlatinumPlugin(cpu=2, ram_mb=2048)               # PT_TOKEN / PT_API_URL
    root_agent = Agent(
        model="gemini-flash-latest",
        name="sandbox_agent",
        instruction="Run code and shell commands in the Platinum sandbox.",
        tools=plugin.get_tools(),
    )

Register the plugin with the app as well (``App(name=..., root_agent=root_agent, plugins=[plugin])``) and closing the
runner deletes the sandbox; without that, ``await plugin.close()`` does.

:class:`PlatinumPlugin` is an ADK ``BasePlugin`` with the Daytona plugin's shape: :meth:`PlatinumPlugin.get_tools`
returns ADK tools that share one sandbox:

- ``execute_command_in_platinum``: a shell command, with an optional working directory and timeout.
- ``execute_code_in_platinum``: a Python program, with optional arguments and timeout.
- ``write_file_to_platinum``, ``read_file_from_platinum``, ``list_files_in_platinum``: files.
- ``delete_platinum_sandbox``: delete the sandbox when the work is done (only one the plugin created).

:class:`PlatinumEnvironment` implements ADK's ``BaseEnvironment``, so ADK's own ``EnvironmentToolset``
(``Execute``, ``ReadFile``, ``EditFile``, ``WriteFile``) runs in a Platinum sandbox too; the plugin's tools are built
on one. Both talk to Platinum's own API through :class:`platinum.AsyncPlatinum`:

- The sandbox is created on first use (``adk-<random>``, ``pt-base`` unless ``template`` says otherwise), or attached
  by ``sandbox_id``. A stopped or archived sandbox is started again, on attach and whenever an operation finds it
  stopped (``auto_stop_minutes``). ``close()`` deletes a sandbox it created and leaves one it attached to alone;
  ``delete_on_close`` changes either.
- Commands run under ``bash -c`` (``sh -c`` on a template without bash) in ``working_dir`` (``/workspace``, created
  on first use), with stdin at EOF. A timeout up to 80 s is one ``POST /v1/sandboxes/:id/exec`` whose deadline the
  guest enforces by killing the command's process group; Platinum's exec holds one HTTP request and cannot wait past
  about 85 s, so a longer timeout, or none, runs as a managed process whose output is streamed. A timed-out command
  reports ``timed_out`` with the output it printed before the deadline and exit code 124.
- Files use the filesystem API. Relative paths resolve against ``working_dir``; the sandbox is the boundary, so
  absolute paths anywhere in it are allowed. Uploads past one request's limit move in parts of 16 MiB less 4 KiB
  (shrunk to the ``max_bytes`` a ``413`` states) joined in the guest; reads past one read's cap are ranged.

``import platinum`` never imports this module or ``google.adk``.
"""

from __future__ import annotations

import asyncio
import errno
import logging
import math
import os
import posixpath
import shlex
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any, Optional, TypeVar, Union, cast

try:
    from google.adk.environment import BaseEnvironment, ExecutionResult
    from google.adk.plugins.base_plugin import BasePlugin
    from google.adk.tools.base_tool import BaseTool
    from google.adk.tools.tool_context import ToolContext
    from google.genai import types
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.adk requires the optional `google-adk` dependency (Python 3.11+). "
        "Install it with: pip install 'platinum-sdk[adk]'"
    ) from _import_error

from . import (
    NotFoundError,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    ProcessEvent,
    _resource_id_segment,
)
from .aio import AsyncPlatinum, AsyncProcess, AsyncSandbox

__all__ = [
    "DEFAULT_COMMAND_TIMEOUT",
    "DEFAULT_MAX_OUTPUT_CHARS",
    "DEFAULT_WORKING_DIR",
    "TIMEOUT_EXIT_CODE",
    "PlatinumEnvironment",
    "PlatinumPlugin",
]

logger = logging.getLogger(__name__)

T = TypeVar("T")
PathArg = Union[str, "os.PathLike[str]"]  # a str or a pathlib path, as ADK passes them

#: Where commands start, and relative paths resolve, unless ``working_dir`` says otherwise.
DEFAULT_WORKING_DIR = "/workspace"
#: Seconds a tool's command may run when the model passes no timeout.
DEFAULT_COMMAND_TIMEOUT = 300.0
#: Characters of each output (or file) a tool returns to the model, as ADK's own environment tools do.
DEFAULT_MAX_OUTPUT_CHARS = 30_000
#: Exit code of a command that hit its deadline (as ``timeout(1)`` reports it).
TIMEOUT_EXIT_CODE = 124

# The longest timeout one POST /exec serves; beyond it (or without one), a managed process.
_EXEC_MAX_S = 80.0
# Client-side slack past the guest-side deadline, so the guest answers first.
_EXEC_HTTP_GRACE_S = 15.0
_PROCESS_GRACE_S = 15.0
_STREAM_MAX_SECONDS = 1800  # the server's own cap on one stream connection
_INTERNAL_TIMEOUT_S = 30.0  # the module's own short commands (joining upload parts)
_STOP_GRACE_S = 10.0  # how long killing a timed-out or cancelled process may take
# One command's output: Platinum's exec answers 413 past 16 MiB, and the managed path keeps the same cap.
_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

# Request-size limits of the filesystem API. One PUT /files is capped by the host proxy (16 MiB less 4 KiB of
# header room on Dev; prod allows 128 MiB less 4 KiB). A deployment with another cap answers 413 with its
# `max_bytes`, and parts shrink to it.
_MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024 - 4096
_MAX_RANGE_READ_BYTES = 50 * 1024 * 1024  # GET /files?offset&limit cap per range
_SCRATCH_ROOT = "/tmp"  # upload parts and the programs execute_code_in_platinum runs
_LIST_MAX_ENTRIES = 500  # entries list_files_in_platinum returns to the model
_LIST_STAT_CONCURRENCY = 16
# A symlink's own permission bits on Linux: `/files/list` describes entries with lstat.
_SYMLINK_MODE = 0o777

_TERMINAL_STATES = frozenset({"deleted", "lost"})
_STARTING_STATES = frozenset({"pending", "provisioning", "starting", "restoring", "resuming"})

# Every command runs as `sh -c _LAUNCH sh <working dir> <command>`. Platinum's exec has no cwd, so the launcher
# enters the working directory (creating it), then runs the command under bash when the template has it (agents
# write bash), with stdin at EOF (a managed process has an open stdin pipe).
_NO_WORKING_DIR = "platinum: cannot enter or create the working directory"
_NO_WORKING_DIR_EXIT = 125
_LAUNCH = (
    'd=$1 c=$2; '
    'if [ -n "$d" ]; then { cd -- "$d" 2>/dev/null || { mkdir -p -- "$d" && cd -- "$d"; }; } '
    f'|| {{ printf "%s\\n" "{_NO_WORKING_DIR}" >&2; exit {_NO_WORKING_DIR_EXIT}; }}; fi; '
    'if command -v bash >/dev/null 2>&1; then exec bash -c "$c" </dev/null; fi; '
    'exec sh -c "$c" </dev/null'
)
# Joins the parts of an upload too large for one request. 120/121: a parent is not a directory / the target is one.
_JOIN_PARTS = (
    't=$1 d=$2; [ -d "$t" ] && exit 121; '
    'mkdir -p -- "$(dirname -- "$t")" 2>/dev/null || exit 120; '
    'cat -- "$d"/part-* > "$t"'
)


# ── small helpers ─────────────────────────────────────────────────────────────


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
        raise ValueError(f"timeout must be a positive finite number of seconds or None, got {timeout!r}")


def _check_create_options(create_options: Optional[Mapping[str, Any]]) -> None:
    for key in ("template", "name", "cpu", "ram_mb", "disk_gb", "env"):
        if create_options and key in create_options:
            raise ValueError(f"pass {key!r} as its own argument, not in create_options")
    # Neither class takes these as arguments: the sandbox is always waited for, for start_timeout seconds.
    for key in ("wait_for_running", "wait_timeout_ms"):
        if create_options and key in create_options:
            raise ValueError(f"{key!r} cannot go in create_options: the sandbox is always waited for; set start_timeout")


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def _decode(data: Union[bytes, bytearray]) -> str:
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
    if code == "disk_full":
        return oserror(OSError, errno.ENOSPC)
    return None


def _write_limit(error: PlatinumError) -> Optional[int]:
    """The per-write byte limit a ``413 payload_too_large`` states, if any."""
    limit = error.body.get("max_bytes") if error.status == 413 and isinstance(error.body, dict) else None
    return limit if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0 else None


def _is_terminal(state: object) -> bool:
    return isinstance(state, str) and (state in _TERMINAL_STATES or state.startswith("failed"))


async def _run_to_completion(call: Callable[[], Awaitable[T]]) -> T:
    """Await ``call`` in a task of its own and see it finish even if the caller is cancelled meanwhile (a created
    sandbox must be recorded, or nothing deletes it); the caller's cancellation is re-raised afterwards."""
    task = asyncio.ensure_future(call())
    cancelled: Optional[asyncio.CancelledError] = None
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


# asyncio holds only weak references to tasks, so a detached kill needs a strong one until it ends.
_pending_kills: set[asyncio.Task[None]] = set()


async def _kill_quietly(process: AsyncProcess) -> None:
    """Kill ``process`` (bounded by ``_STOP_GRACE_S``), even while the caller is being cancelled."""
    task = asyncio.ensure_future(process.kill())
    _pending_kills.add(task)
    task.add_done_callback(_pending_kills.discard)
    try:
        await asyncio.wait_for(asyncio.shield(task), _STOP_GRACE_S)
    except asyncio.CancelledError:
        raise  # a repeated cancel: the kill keeps running on its own
    except Exception as e:  # the kill must not replace the original outcome
        logger.debug("Platinum: killing process %s failed: %s", process.handle, e)


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    """``text`` cut to about ``limit`` characters, keeping its start and its end (where errors and summaries are)."""
    if len(text) <= limit:
        return text, False
    head = limit // 2
    tail = limit - head
    omitted = len(text) - head - tail
    return f"{text[:head]}\n... ({omitted} characters omitted, {len(text)} in all) ...\n{text[-tail:]}", True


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

    def result(self, exit_code: int, *, timed_out: bool = False) -> ExecutionResult:
        stdout = _decode(self.stdout)
        if self.dropped:
            stdout = (
                f"[{self.dropped} bytes of output were lost before they could be read: the sandbox keeps the last "
                f"256 KiB of each output stream of a running command]\n{stdout}"
            )
        return ExecutionResult(exit_code=exit_code, stdout=stdout, stderr=_decode(self.stderr), timed_out=timed_out)


class OutputTooLargeError(RuntimeError):
    """A command printed more than Platinum's 16 MiB limit for one command's output."""


# ── the environment ───────────────────────────────────────────────────────────


class PlatinumEnvironment(BaseEnvironment):
    """A Platinum sandbox as an ADK ``BaseEnvironment``.

    Building one does no I/O. ``initialize()`` (or the first operation) creates a sandbox, or attaches to the one
    ``sandbox_id`` names; :meth:`get_sandbox` returns its :class:`platinum.AsyncSandbox` handle for what the
    environment has no verb for (snapshots, exposed ports, managed processes, metrics).

    Args:
        sandbox: A sandbox you already have; its client is used and left open.
        sandbox_id: The id of a sandbox to attach to on first use.
        client: An :class:`AsyncPlatinum` to create or attach with, on the event loop you use the environment from;
            you close it. Without it the environment opens its own from ``token``/``api_url`` (default
            ``PT_TOKEN``/``PT_API_URL``), one per event loop (ADK's synchronous ``Runner.run`` starts a loop per
            call), and closes it in :meth:`close`.
        template: Template of a new sandbox (the API's default, ``pt-base``, when ``None``).
        name: Name of a new sandbox (``adk-<random>`` when ``None``); unique among the org's active sandboxes.
        cpu, ram_mb, disk_gb: Shape of a new sandbox (the template's defaults when ``None``).
        env: Environment variables of every command: set on a new sandbox at create, and on an attached one when it
            is attached. Nothing is read from the host environment.
        working_dir: Absolute directory commands start in and relative paths resolve against, created on first use.
        create_options: More ``AsyncPlatinum.sandboxes.create`` options for a new sandbox, passed as they are
            (``region``, ``secrets``, ``network``, ``auto_stop_minutes``, ``metadata``, ``volumes``, ...).
        delete_on_close: Whether :meth:`close` deletes the sandbox. ``None``: a sandbox this environment created is
            deleted, one it attached to (``sandbox``, ``sandbox_id``) is not.
        start_timeout: Seconds to wait for a created or started sandbox to be running.
        file_transfer_timeout: Seconds one filesystem request may take.
    """

    def __init__(
        self,
        *,
        sandbox: Optional[AsyncSandbox] = None,
        sandbox_id: Optional[str] = None,
        client: Optional[AsyncPlatinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        template: Optional[str] = None,
        name: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        env: Optional[Mapping[str, str]] = None,
        working_dir: str = DEFAULT_WORKING_DIR,
        create_options: Optional[Mapping[str, Any]] = None,
        delete_on_close: Optional[bool] = None,
        start_timeout: float = 120.0,
        file_transfer_timeout: float = 600.0,
    ) -> None:
        if sandbox is not None and sandbox_id is not None:
            raise ValueError("pass either `sandbox` or `sandbox_id`, not both")
        if (client is not None or sandbox is not None) and (token is not None or api_url is not None):
            raise ValueError("pass either `client`/`sandbox` or `token`/`api_url`, not both")
        if sandbox_id is not None:
            try:
                _resource_id_segment(sandbox_id, "sandbox id")
            except PlatinumError as e:
                raise ValueError(f"invalid sandbox_id {sandbox_id!r}: {e}") from None
        _check_env(env)
        if not isinstance(working_dir, str) or not posixpath.isabs(working_dir) or "\0" in working_dir:
            raise ValueError(f"working_dir must be an absolute path, got {working_dir!r}")
        if start_timeout <= 0 or file_transfer_timeout <= 0:
            raise ValueError("start_timeout and file_transfer_timeout must be positive")
        _check_create_options(create_options)
        self._shared_client = sandbox._c if sandbox is not None else client
        self._token = token
        self._api_url = api_url
        self._own_client: Optional[AsyncPlatinum] = None
        self._own_loop: Optional[asyncio.AbstractEventLoop] = None
        self._template = template
        self._requested_name = name
        self._name = name
        self._cpu = cpu
        self._ram_mb = ram_mb
        self._disk_gb = disk_gb
        self._env = dict(env) if env else {}
        self._working_dir = "/" + posixpath.normpath(working_dir).lstrip("/")
        self._create_options = dict(create_options or {})
        self._start_timeout = start_timeout
        self._file_transfer_timeout = file_transfer_timeout
        # The sandbox: the caller's handle, or an id and the API origin that serves it (a regional sandbox
        # answers on its own control plane).
        self._given = sandbox
        self._attach_id = sandbox.id if sandbox is not None else sandbox_id
        self._sandbox_id: Optional[str] = None
        self._origin: Optional[str] = None
        self._delete_on_close = delete_on_close
        self._lock: Optional[asyncio.Lock] = None
        self._lock_loop: Optional[asyncio.AbstractEventLoop] = None
        self._is_initialized = False

    # ── identity and lifecycle ────────────────────────────────────────────

    @property
    def sandbox_id(self) -> Optional[str]:
        """The Platinum sandbox id: ``None`` until the sandbox is created or attached."""
        return self._sandbox_id

    @property
    def working_dir(self) -> Path:
        """The directory commands start in and relative paths resolve against (inside the sandbox)."""
        return Path(self._working_dir)

    @property
    def owns_sandbox(self) -> bool:
        """Whether :meth:`close` deletes the sandbox (and the plugin's ``delete_platinum_sandbox`` tool may)."""
        if self._delete_on_close is not None:
            return self._delete_on_close
        return self._attach_id is None

    def _client(self) -> AsyncPlatinum:
        """The API client for this event loop."""
        if self._shared_client is not None:
            return self._shared_client
        loop = asyncio.get_running_loop()
        if self._own_client is None or self._own_loop is not loop:
            # A client opened on another loop cannot be used (or closed) from this one.
            self._own_client = AsyncPlatinum(token=self._token, api_url=self._api_url)
            self._own_loop = loop
        return self._own_client

    def _handle(self) -> AsyncSandbox:
        if self._given is not None:
            return self._given
        assert self._sandbox_id is not None
        return AsyncSandbox(self._client()._for_origin(self._origin), self._sandbox_id)

    async def initialize(self, *, ctx: Any = None) -> None:
        """Create or attach to the sandbox. Idempotent; the other operations call it themselves."""
        await self.get_sandbox()

    async def get_sandbox(self) -> AsyncSandbox:
        """The :class:`platinum.AsyncSandbox`, created or attached to on first use."""
        if self._sandbox_id is None:
            loop = asyncio.get_running_loop()
            if self._lock is None or self._lock_loop is not loop:
                self._lock, self._lock_loop = asyncio.Lock(), loop
            async with self._lock:  # concurrent first operations share one sandbox
                if self._sandbox_id is None:
                    if self._attach_id is not None:
                        await self._attach(self._attach_id)
                    else:
                        # Finished even if the caller is cancelled, so a created sandbox is recorded.
                        await _run_to_completion(self._create)
                    self._is_initialized = True
        return self._handle()

    async def _create(self) -> None:
        client = self._client()
        name = self._name or f"adk-{uuid.uuid4().hex[:12]}"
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
                # The create succeeded and the wait for `running` did not: the body is the record. Recorded, so
                # close() deletes it.
                self._record(created, e.body.get("api_url"))
                raise
            if isinstance(e, (PlatinumTimeoutError, PlatinumConnectionError)) or e.code == "name_taken":
                # The reply was lost, or an earlier attempt's sandbox holds the name: find it.
                found = await self._find_by_name(client, name)
                if found is not None:
                    self._record(found["id"], found.get("api_url"))
                    logger.info("Found Platinum sandbox %s (%s) after %s", found["id"], name, e.code)
                    await self._ensure_running(self._handle(), found.get("state"))
                    return
            raise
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
                if not _is_terminal(row.get("state")):
                    return row
        return None

    def _record(self, sandbox_id: str, origin: object) -> None:
        self._sandbox_id = sandbox_id
        self._origin = origin if isinstance(origin, str) and origin else None

    async def _attach(self, sandbox_id: str) -> None:
        if self._given is not None:
            info = await self._given.refresh()
        else:
            info = await self._client().sandboxes.get(sandbox_id)
        state = info.get("state")
        if _is_terminal(state):
            raise RuntimeError(f"The Platinum sandbox {sandbox_id!r} is {state} and cannot be used.")
        self._sandbox_id = sandbox_id
        self._origin = info.get("api_url") if isinstance(info.get("api_url"), str) else None
        handle = self._handle()
        await self._ensure_running(handle, state)
        if self._env:
            await handle.set_env(dict(self._env))

    async def _ensure_running(self, handle: AsyncSandbox, state: object) -> None:
        if state == "running":
            return
        if state in _STARTING_STATES:
            await handle.wait_state("running", timeout=self._start_timeout)
            return
        logger.info("Platinum sandbox %s is %s; starting it", handle.id, state)
        await handle.start(wait_for_running=True, wait_timeout_ms=int(self._start_timeout * 1000))

    async def _call(self, operation: Callable[[AsyncSandbox], Awaitable[T]], *, path: Optional[str] = None) -> T:
        """Run ``operation`` on the sandbox. A sandbox that is not running (``auto_stop_minutes``, or a stop from
        elsewhere) is started and the operation run once more: that refusal means nothing ran. A filesystem refusal
        becomes the builtin file error it describes."""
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
            if e.code == "sandbox_not_found":
                raise RuntimeError(f"The Platinum sandbox {handle.id} no longer exists.") from e
            if path is not None and 400 <= e.status < 500:
                mapped = _path_error(e, path)
                if mapped is not None:
                    raise mapped from e
            raise

    async def delete_sandbox(self) -> Optional[str]:
        """Delete the sandbox (one that is already gone is not an error) and return its id, or ``None`` when there
        was none yet. A later operation creates a new sandbox."""
        sandbox_id = self._sandbox_id or self._attach_id
        if sandbox_id is None:
            return None
        try:
            if self._sandbox_id is None:
                # Not attached yet: look it up for the origin that serves it, without starting it.
                info = await (self._given.refresh() if self._given is not None else self._client().sandboxes.get(sandbox_id))
                self._sandbox_id = sandbox_id
                self._origin = info.get("api_url") if isinstance(info.get("api_url"), str) else None
            await self._handle().delete()
        except NotFoundError:
            pass
        logger.info("Deleted Platinum sandbox %s", sandbox_id)
        self._sandbox_id = None
        self._origin = None
        self._name = self._requested_name  # a new sandbox gets a new generated name
        self._is_initialized = False
        if sandbox_id == self._attach_id:
            # The sandbox it attached to is gone: a later operation creates a new one, which it then owns
            # (unless delete_on_close=False says otherwise).
            self._given = None
            self._attach_id = None
        return sandbox_id

    async def close(self) -> None:
        """Delete the sandbox if this environment owns it (see ``delete_on_close``), and close the API client it
        opened for itself. Idempotent; a later operation starts over."""
        try:
            if (self._sandbox_id or self._attach_id) is not None and self.owns_sandbox:
                await self.delete_sandbox()
        finally:
            self._is_initialized = False
            client, self._own_client, self._own_loop = self._own_client, None, None
            if client is not None:
                try:
                    await client.aclose()
                except Exception as e:  # pragma: no cover - closing a client on its own loop does not fail
                    logger.debug("Platinum: closing the API client failed: %s", e)

    async def __aenter__(self) -> PlatinumEnvironment:
        await self.initialize()
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    # ── commands ──────────────────────────────────────────────────────────

    async def execute(self, command: str, *, timeout: Optional[float] = None, ctx: Any = None) -> ExecutionResult:
        """Run a shell command in ``working_dir`` and wait for it.

        Args:
            command: The command, run with ``bash -c`` (``sh -c`` where the template has no bash).
            timeout: Seconds it may run; ``None`` means no limit. Up to 80 s is one exec request, longer (or
                ``None``) a managed process.
            ctx: The calling agent run's context, which ADK passes from 2.15 on. Unused: the sandbox is chosen
                when the environment is built.

        Returns:
            ``ExecutionResult``; on a timeout ``timed_out`` is set, ``exit_code`` is 124 and the output is what the
            command printed before the deadline.

        Raises:
            OutputTooLargeError: The command printed more than 16 MiB.
        """
        return await self.run_command(command, timeout=timeout)

    async def run_command(
        self, command: str, *, timeout: Optional[float] = None, cwd: Optional[PathArg] = None
    ) -> ExecutionResult:
        """:meth:`execute` with another starting directory: ``cwd``, absolute or relative to ``working_dir``,
        created if it is missing."""
        if not isinstance(command, str):
            raise TypeError(f"command must be a string, got {type(command).__name__}")
        _check_timeout(timeout)
        directory = self.resolve(cwd) if cwd is not None else self._working_dir
        argv = ["sh", "-c", _LAUNCH, "sh", directory, command]
        if timeout is not None and timeout <= _EXEC_MAX_S:
            return await self._call(lambda handle: self._exec(handle, argv, timeout))
        return await self._call(lambda handle: self._process(handle, argv, timeout))

    def _result(self, exit_code: int, stdout: str, stderr: str, directory: str) -> ExecutionResult:
        if exit_code == _NO_WORKING_DIR_EXIT and not stdout and stderr.endswith(_NO_WORKING_DIR + "\n"):
            raise NotADirectoryError(
                errno.ENOTDIR, f"cannot enter or create the directory in Platinum sandbox {self._sandbox_id}",
                directory,
            )
        return ExecutionResult(exit_code=exit_code, stdout=stdout, stderr=stderr)

    async def _exec(self, handle: AsyncSandbox, argv: list[str], timeout: float) -> ExecutionResult:
        """One ``POST /exec``; the guest kills the command's process group at ``timeout``."""
        sid = _resource_id_segment(handle.id, "sandbox id")
        try:
            response = await handle._c.request(
                "POST", f"/v1/sandboxes/{sid}/exec",
                json={"cmd": argv, "timeout_ms": max(1, math.ceil(timeout * 1000))},
                timeout=timeout + _EXEC_HTTP_GRACE_S,
            )
        except PlatinumTimeoutError:
            # No answer: the guest's deadline has passed, so the command is gone.
            return ExecutionResult(exit_code=TIMEOUT_EXIT_CODE, timed_out=True,
                                   stderr="[no answer from the sandbox before the deadline]")
        except PlatinumError as e:
            if e.status == 413 and e.code == "output_too_large":
                # The command ran and finished; running it again would run it twice.
                raise OutputTooLargeError(
                    "The command ran, but its output was over Platinum's 16 MiB limit for one command and was "
                    "discarded. Redirect it to a file (cmd > out.log 2>&1) and read part of that file."
                ) from e
            raise
        result = response.get("result") if isinstance(response, dict) else None
        if not isinstance(result, dict):
            raise PlatinumError(0, response, f"Platinum sandbox {handle.id}: malformed exec response", "malformed_exec_response")
        stdout, stderr = _text(result.get("stdout")), _text(result.get("stderr"))
        if result.get("timed_out") is True:
            return ExecutionResult(exit_code=TIMEOUT_EXIT_CODE, stdout=stdout, stderr=stderr, timed_out=True)
        exit_code = result.get("exit_code")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool):
            exit_code = 0 if result.get("ok") is not False else 1
        error_text = result.get("error")
        if result.get("ok") is False and isinstance(error_text, str) and error_text and not stderr:
            stderr = error_text  # the guest could not start the launcher at all
        return self._result(exit_code, stdout, stderr, argv[4])

    async def _process(self, handle: AsyncSandbox, argv: list[str], timeout: Optional[float]) -> ExecutionResult:
        """A managed process, its output streamed until it exits. ``timeout`` is armed in the guest, with a client
        deadline behind it."""
        guest_ms = max(1, math.ceil(timeout * 1000)) if timeout is not None else None
        process = await handle.process.start(argv, timeout_ms=guest_ms)
        capture = _Capture()
        max_seconds = min(_STREAM_MAX_SECONDS, int(timeout + _PROCESS_GRACE_S)) if timeout is not None else _STREAM_MAX_SECONDS

        async def follow() -> Optional[ProcessEvent]:
            """The exit event, or None once the output is over the cap."""
            stream = cast(
                "AsyncGenerator[ProcessEvent, None]",
                process.stream(encoding="base64", max_seconds=max(1, max_seconds)),
            )
            try:
                async for event in stream:
                    if event.type in ("stdout", "stderr"):
                        if not capture.add(event):
                            return None
                    elif event.type == "exit":
                        return event
            finally:
                await stream.aclose()
            raise PlatinumError(0, None, f"process {process.handle}: output stream ended without an exit", "stream_ended")

        try:
            exit_event = await asyncio.wait_for(follow(), timeout + _PROCESS_GRACE_S if timeout is not None else None)
        except asyncio.TimeoutError:
            await _kill_quietly(process)
            return capture.result(TIMEOUT_EXIT_CODE, timed_out=True)
        except BaseException:
            # Cancelled, or the stream failed: do not leave the command running.
            await _kill_quietly(process)
            raise
        if exit_event is None:
            await _kill_quietly(process)
            raise OutputTooLargeError(
                "The command's output exceeded Platinum's 16 MiB limit for one command; it was stopped. Redirect its "
                "output to a file (cmd > out.log 2>&1) and read part of that file."
            )
        if exit_event.timed_out:
            return capture.result(TIMEOUT_EXIT_CODE, timed_out=True)
        exit_code = exit_event.exit_code
        if exit_event.exit_signal:
            exit_code = 128 + exit_event.exit_signal  # as `sh` reports a signal death
        elif exit_code is None or exit_code < 0:
            exit_code = await self._final_exit_code(process)
        result = capture.result(exit_code)
        return self._result(result.exit_code, result.stdout, result.stderr, argv[4])

    @staticmethod
    async def _final_exit_code(process: AsyncProcess) -> int:
        try:
            await process.refresh()
        except PlatinumError:
            return -1
        if process.exit_signal:
            return 128 + process.exit_signal
        return process.exit_code if process.exit_code is not None else -1

    # ── files ─────────────────────────────────────────────────────────────

    def resolve(self, path: PathArg) -> str:
        """``path`` as the sandbox sees it: relative paths resolve against ``working_dir``; normalized, no NUL."""
        text = os.fspath(path)
        if not isinstance(text, str):
            raise TypeError(f"path must be a string, got {type(text).__name__}")
        if not text:
            raise ValueError("path must not be empty")
        if "\0" in text:
            raise ValueError("path must not contain NUL bytes")
        joined = posixpath.join(self._working_dir, text)  # an absolute `text` replaces the working directory
        return "/" + posixpath.normpath(joined).lstrip("/")  # normpath keeps a leading `//`

    async def read_file(self, path: PathArg, *, ctx: Any = None) -> bytes:
        """The file's bytes. Raises ``FileNotFoundError``, ``IsADirectoryError``, ``PermissionError``, ..."""
        resolved = self.resolve(path)
        return await self._call(lambda handle: self._read(handle, resolved), path=resolved)

    async def _read(self, handle: AsyncSandbox, path: str) -> bytes:
        try:
            return bytes(await handle.files.read(path, timeout=self._file_transfer_timeout))
        except PlatinumError as e:
            if not (e.status == 413 and e.code == "file_too_large"):
                raise
        # Past one read's limit: ranged reads until EOF.
        out = bytearray()
        while True:
            chunk, eof, _ = await self._read_range(handle, path, len(out), _MAX_RANGE_READ_BYTES)
            out.extend(chunk)
            if eof or len(chunk) < _MAX_RANGE_READ_BYTES:
                return bytes(out)

    async def _read_range(self, handle: AsyncSandbox, path: str, offset: int, limit: int) -> tuple[bytes, bool, Optional[int]]:
        """``limit`` bytes from ``offset``: (bytes, at end of file, the file's size if the API said)."""
        sid = _resource_id_segment(handle.id, "sandbox id")
        response = await handle._c.request(
            "GET", f"/v1/sandboxes/{sid}/files",
            query={"path": path, "offset": offset, "limit": limit},
            raw_response=True, timeout=self._file_transfer_timeout,
        )
        total = response.headers.get("x-total-bytes")
        size = int(total) if isinstance(total, str) and total.isdigit() else None
        return bytes(response.content), response.headers.get("x-pt-eof") == "true", size

    async def read_file_head(self, path: PathArg, limit: int) -> tuple[bytes, int]:
        """At most the first ``limit`` bytes of a file, in one ranged read: (bytes, the file's size)."""
        if limit <= 0:
            raise ValueError("limit must be positive")
        resolved = self.resolve(path)
        chunk, eof, size = await self._call(
            lambda handle: self._read_range(handle, resolved, 0, min(limit, _MAX_RANGE_READ_BYTES)), path=resolved
        )
        if size is None:
            size = len(chunk) if eof else len(chunk) + 1
        return chunk, size

    async def write_file(self, path: PathArg, content: Union[str, bytes], *, ctx: Any = None) -> None:
        """Write the file, creating parent directories (a ``str`` is written as UTF-8)."""
        resolved = self.resolve(path)
        if isinstance(content, str):
            data = content.encode("utf-8")
        elif isinstance(content, (bytes, bytearray, memoryview)):
            data = bytes(content)
        else:
            raise TypeError(f"content must be str or bytes, got {type(content).__name__}")
        await self._call(lambda handle: self._write(handle, resolved, data), path=resolved)

    async def _write(self, handle: AsyncSandbox, path: str, data: bytes) -> None:
        """One PUT (it creates parents); past one request's limit, parts joined in the guest."""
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
        parts_dir = f"{_SCRATCH_ROOT}/.adk-upload-{uuid.uuid4().hex}"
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
            joined = await self._exec(
                handle, ["sh", "-c", _JOIN_PARTS, "sh", path, parts_dir],
                min(_EXEC_MAX_S, max(_INTERNAL_TIMEOUT_S, self._file_transfer_timeout)),
            )
            if joined.exit_code == 121:
                raise IsADirectoryError(errno.EISDIR, os.strerror(errno.EISDIR), path)
            if joined.exit_code == 120:
                raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), path)
            if joined.timed_out or joined.exit_code != 0:
                raise PlatinumError(0, None, f"joining the uploaded parts of {path} failed: {joined.stderr.strip()[:500]}",
                                    "upload_join_failed")
        finally:
            try:
                await asyncio.wait_for(asyncio.shield(handle.files.delete(parts_dir, recurse=True)), _INTERNAL_TIMEOUT_S)
            except (PlatinumError, asyncio.TimeoutError) as e:
                logger.debug("Platinum sandbox %s: removing %s failed: %s", handle.id, parts_dir, e)

    async def list_dir(self, path: PathArg) -> list[dict[str, Any]]:
        """The directory's entries, sorted by name: ``{"name", "path", "is_dir", "size"}`` (``size`` is ``None``
        for a directory). Symlinks are followed; one that leads nowhere reads as a file of unknown size."""
        resolved = self.resolve(path)
        return await self._call(lambda handle: self._list(handle, resolved), path=resolved)

    async def _list(self, handle: AsyncSandbox, path: str) -> list[dict[str, Any]]:
        raw = await handle.files.list(path)
        entries: list[Optional[dict[str, Any]]] = [None] * len(raw)
        limit = asyncio.Semaphore(_LIST_STAT_CONCURRENCY)

        async def entry(index: int, item: dict[str, Any]) -> None:
            name = item.get("name")
            if not isinstance(name, str) or not name:
                return
            full = posixpath.join(path, name)
            is_dir = bool(item.get("is_dir"))
            size = item.get("size")
            if not is_dir and item.get("mode") == _SYMLINK_MODE:
                # Perhaps a symlink (the listing lstats): follow it.
                async with limit:
                    try:
                        target: Optional[dict[str, Any]] = await handle.files.stat(full)
                    except PlatinumError:
                        target = None
                is_dir = bool(target and target.get("is_dir"))
                size = target.get("size") if target else None
            entries[index] = {"name": name, "path": full, "is_dir": is_dir,
                              "size": None if is_dir or not isinstance(size, int) else size}

        await asyncio.gather(*(entry(i, item) for i, item in enumerate(raw) if isinstance(item, dict)))
        return sorted((e for e in entries if e is not None), key=lambda e: str(e["name"]))


# ── the plugin and its tools ──────────────────────────────────────────────────


def _string(description: str) -> types.Schema:
    return types.Schema(type=types.Type.STRING, description=description)


def _integer(description: str) -> types.Schema:
    return types.Schema(type=types.Type.INTEGER, description=description)


class _PlatinumTool(BaseTool):
    """An ADK tool on a :class:`PlatinumEnvironment`. A failure is returned to the model as
    ``{"status": "error", "error": ...}`` (as ADK's own environment tools do) instead of ending the run."""

    _properties: dict[str, types.Schema] = {}
    _required: list[str] = []

    def __init__(self, plugin: PlatinumPlugin, *, name: str, description: str) -> None:
        super().__init__(name=name, description=description)
        self._plugin = plugin

    @property
    def environment(self) -> PlatinumEnvironment:
        return self._plugin.environment

    def _get_declaration(self) -> Optional[types.FunctionDeclaration]:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=(
                types.Schema(type=types.Type.OBJECT, properties=dict(self._properties), required=list(self._required) or None)
                if self._properties
                else None
            ),
        )

    async def run_async(self, *, args: dict[str, Any], tool_context: ToolContext) -> Any:
        try:
            for key in self._required:
                if not isinstance(args.get(key), str) or (key != "content" and not args[key]):
                    return {"status": "error", "error": f"`{key}` is required and must be a string."}
            return await self._run(args)
        except Exception as e:
            logger.debug("Platinum tool %s failed: %s", self.name, e, exc_info=True)
            return {"status": "error", "error": f"{type(e).__name__}: {e}"}

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:  # pragma: no cover - every tool overrides it
        raise NotImplementedError

    def _detect_error_in_response(self, response: Any) -> Optional[str]:
        """ADK's telemetry hook: the tool's own error responses are tool errors."""
        if isinstance(response, dict) and response.get("status") == "error":
            return "TOOL_ERROR"
        return None

    def _timeout(self, args: dict[str, Any]) -> float:
        value = args.get("timeout")
        if value is None:
            return self._plugin.command_timeout
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise ValueError(f"timeout must be a positive number of seconds, got {value!r}")
        return float(value)

    def _command_response(self, result: ExecutionResult, timeout: float) -> dict[str, Any]:
        limit = self._plugin.max_output_chars
        stdout, cut_out = _truncate(result.stdout, limit)
        stderr, cut_err = _truncate(result.stderr, limit)
        response: dict[str, Any] = {
            "status": "ok" if result.exit_code == 0 and not result.timed_out else "error",
            "exit_code": result.exit_code,
            "stdout": stdout,
            "stderr": stderr,
        }
        if cut_out or cut_err:
            response["truncated"] = True
        if result.timed_out:
            response["timed_out"] = True
            response["error"] = (
                f"The command timed out after {timeout:g} s and was stopped; stdout and stderr hold what it printed "
                "before. Pass a larger `timeout`, or run it in the background (nohup cmd > out.log 2>&1 &)."
            )
        return response


class _ExecuteCommandTool(_PlatinumTool):
    _properties = {
        "command": _string("The shell command to run (bash). Chain dependent commands with &&."),
        "cwd": _string("Directory to run it in, absolute or relative to the working directory. Default: the working directory."),
        "timeout": _integer(f"Seconds it may run before it is stopped. Default: {DEFAULT_COMMAND_TIMEOUT:g}."),
    }
    _required = ["command"]

    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="execute_command_in_platinum",
            description=(
                "Run a shell command in the Platinum sandbox, a Linux microVM, and return its exit code, stdout and "
                "stderr. Commands start in the working directory; files and installed packages persist between calls."
            ),
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        timeout = self._timeout(args)
        cwd = args.get("cwd") or None
        result = await self.environment.run_command(args["command"], timeout=timeout, cwd=cwd)
        return self._command_response(result, timeout)


class _ExecuteCodeTool(_PlatinumTool):
    _properties = {
        "code": _string("The Python 3 program to run."),
        "argv": types.Schema(type=types.Type.ARRAY, items=types.Schema(type=types.Type.STRING),
                             description="Optional command line arguments (sys.argv[1:])."),
        "timeout": _integer(f"Seconds it may run before it is stopped. Default: {DEFAULT_COMMAND_TIMEOUT:g}."),
    }
    _required = ["code"]

    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="execute_code_in_platinum",
            description=(
                "Run a Python 3 program in the Platinum sandbox and return its exit code, stdout and stderr. It runs "
                "in the working directory, so it can read and write the files the other tools see."
            ),
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        timeout = self._timeout(args)
        argv = args.get("argv") or []
        if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv):
            raise ValueError("argv must be a list of strings")
        script = f"{_SCRATCH_ROOT}/.adk-code-{uuid.uuid4().hex}.py"
        await self.environment.write_file(script, args["code"])
        quoted = shlex.quote(script)
        # The program file goes in the same command, so one exec runs it and removes it.
        command = f"python3 {quoted} {' '.join(shlex.quote(a) for a in argv)}; s=$?; rm -f -- {quoted}; exit $s"
        result = await self.environment.run_command(command, timeout=timeout)
        response = self._command_response(result, timeout)
        if result.timed_out:  # the timeout stopped the shell before its `rm`
            try:
                await self.environment.run_command(f"rm -f -- {quoted}", timeout=_INTERNAL_TIMEOUT_S)
            except Exception as e:
                logger.debug("Platinum: removing %s failed: %s", script, e)
        return response


class _WriteFileTool(_PlatinumTool):
    _properties = {
        "file_path": _string("Path of the file, absolute or relative to the working directory."),
        "content": _string("The whole content of the file."),
    }
    _required = ["file_path", "content"]

    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="write_file_to_platinum",
            description="Create or overwrite a text file in the Platinum sandbox. Parent directories are created.",
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        path = self.environment.resolve(args["file_path"])
        data = args["content"].encode("utf-8")
        await self.environment.write_file(path, data)
        return {"status": "ok", "path": path, "bytes": len(data)}


class _ReadFileTool(_PlatinumTool):
    _properties = {"file_path": _string("Path of the file, absolute or relative to the working directory.")}
    _required = ["file_path"]

    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="read_file_from_platinum",
            description=(
                "Read a text file from the Platinum sandbox, such as a script's output or a generated file. A long "
                "file is cut; read parts of it with execute_command_in_platinum (sed -n, head, tail)."
            ),
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        path = self.environment.resolve(args["file_path"])
        limit = self._plugin.max_output_chars
        # One ranged read of what can be returned (a UTF-8 character is at most 4 bytes), not the whole file.
        data, size = await self.environment.read_file_head(path, limit * 4 + 4)
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError as e:
            if size <= len(data) or e.start < len(data) - 3:  # not just a character the range cut in two
                return {"status": "error", "path": path, "size": size,
                        "error": f"The file is not UTF-8 text ({size} bytes). Inspect it with execute_command_in_platinum (file, xxd)."}
            text = data[: e.start].decode("utf-8")
        response: dict[str, Any] = {"status": "ok", "path": path, "size": size}
        if len(text) > limit or size > len(data):
            text = text[:limit]
            response["truncated"] = True
            response["note"] = (f"Only the start of the file is shown ({size} bytes in all). Read the rest with "
                                "execute_command_in_platinum (sed -n 'X,Yp', tail).")
        response["content"] = text
        return response


class _ListFilesTool(_PlatinumTool):
    _properties = {"path": _string("Directory to list, absolute or relative to the working directory. Default: the working directory.")}

    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="list_files_in_platinum",
            description="List a directory in the Platinum sandbox: each entry's name, type (file or dir) and size in bytes.",
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        raw = args.get("path")
        if raw is not None and not isinstance(raw, str):
            raise ValueError("path must be a string")
        path = self.environment.resolve(raw or ".")
        entries = await self.environment.list_dir(path)
        listed = [{"name": e["name"], "type": "dir" if e["is_dir"] else "file", "size": e["size"]}
                  for e in entries[:_LIST_MAX_ENTRIES]]
        response: dict[str, Any] = {"status": "ok", "path": path, "entries": listed}
        if len(entries) > _LIST_MAX_ENTRIES:
            response["truncated"] = True
            response["note"] = f"{len(entries)} entries; the first {_LIST_MAX_ENTRIES} by name are shown."
        return response


class _DeleteSandboxTool(_PlatinumTool):
    def __init__(self, plugin: PlatinumPlugin) -> None:
        super().__init__(
            plugin,
            name="delete_platinum_sandbox",
            description=(
                "Delete the Platinum sandbox when the task is finished and nothing in it is needed any more. Every "
                "file in it is lost; a later sandbox tool call starts a new, empty sandbox."
            ),
        )

    async def _run(self, args: dict[str, Any]) -> dict[str, Any]:
        env = self.environment
        if not env.owns_sandbox:
            return {"status": "error", "error": "This sandbox was given to the agent to use, not created for it; it is not deleted."}
        deleted = await env.delete_sandbox()
        if deleted is None:
            return {"status": "ok", "deleted": None, "note": "No sandbox had been created yet."}
        return {"status": "ok", "deleted": deleted}


class PlatinumPlugin(BasePlugin):
    """Platinum sandbox tools for ADK agents, on one shared sandbox.

    ``get_tools()`` returns the tools to give an agent; registering the plugin with the ``App``
    (``plugins=[plugin]``) makes closing the runner delete the sandbox. Building the plugin does no I/O: the sandbox
    is created (or attached, with ``sandbox_id``) by the first tool call. The keyword arguments are those of
    :class:`PlatinumEnvironment`; or pass ``environment=`` to share one.

    Args:
        plugin_name: The plugin's name in the runner.
        environment: A :class:`PlatinumEnvironment` to use instead of building one from the other arguments.
        command_timeout: Seconds a command or program may run when the model passes no ``timeout``.
        max_output_chars: Characters of each output stream, or of a file, returned to the model; the middle of a
            longer output is cut.
    """

    def __init__(
        self,
        *,
        plugin_name: str = "platinum_plugin",
        environment: Optional[PlatinumEnvironment] = None,
        command_timeout: float = DEFAULT_COMMAND_TIMEOUT,
        max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
        sandbox: Optional[AsyncSandbox] = None,
        sandbox_id: Optional[str] = None,
        client: Optional[AsyncPlatinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        template: Optional[str] = None,
        name: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        env: Optional[Mapping[str, str]] = None,
        working_dir: str = DEFAULT_WORKING_DIR,
        create_options: Optional[Mapping[str, Any]] = None,
        delete_on_close: Optional[bool] = None,
        start_timeout: float = 120.0,
        file_transfer_timeout: float = 600.0,
    ) -> None:
        if command_timeout is None:
            raise ValueError("command_timeout must be a positive number of seconds")
        _check_timeout(command_timeout)
        if isinstance(max_output_chars, bool) or not isinstance(max_output_chars, int) or max_output_chars <= 0:
            raise ValueError(f"max_output_chars must be a positive integer, got {max_output_chars!r}")
        super().__init__(name=plugin_name)
        if environment is None:
            environment = PlatinumEnvironment(
                sandbox=sandbox, sandbox_id=sandbox_id, client=client, token=token, api_url=api_url,
                template=template, name=name, cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb, env=env,
                working_dir=working_dir, create_options=create_options, delete_on_close=delete_on_close,
                start_timeout=start_timeout, file_transfer_timeout=file_transfer_timeout,
            )
        elif any(v is not None for v in (sandbox, sandbox_id, client, token, api_url, template, name, cpu, ram_mb,
                                         disk_gb, env, create_options, delete_on_close)) or working_dir != DEFAULT_WORKING_DIR:
            raise ValueError("pass either `environment` or the sandbox options it would be built from, not both")
        self.environment = environment
        self.command_timeout = float(command_timeout)
        self.max_output_chars = max_output_chars

    @property
    def sandbox_id(self) -> Optional[str]:
        """The Platinum sandbox id: ``None`` until the first tool call creates or attaches it."""
        return self.environment.sandbox_id

    def get_tools(self) -> list[BaseTool]:
        """The plugin's tools, sharing its sandbox: ``execute_command_in_platinum``, ``execute_code_in_platinum``,
        ``write_file_to_platinum``, ``read_file_from_platinum``, ``list_files_in_platinum`` and
        ``delete_platinum_sandbox``."""
        return [
            _ExecuteCommandTool(self),
            _ExecuteCodeTool(self),
            _WriteFileTool(self),
            _ReadFileTool(self),
            _ListFilesTool(self),
            _DeleteSandboxTool(self),
        ]

    async def get_sandbox(self) -> AsyncSandbox:
        """The :class:`platinum.AsyncSandbox` the tools use, created or attached on first use."""
        return await self.environment.get_sandbox()

    async def delete_sandbox(self) -> Optional[str]:
        """Delete the sandbox now, whoever created it; returns its id (``None`` if there was none yet)."""
        return await self.environment.delete_sandbox()

    async def close(self) -> None:
        """Called when the runner closes: deletes the sandbox the plugin created (see ``delete_on_close``)."""
        await self.environment.close()
