"""Platinum sandbox provider for the OpenAI Agents SDK (``agents.sandbox``).

Run ``SandboxAgent``\\ s on Platinum microVMs::

    pip install "platinum-sdk[openai-agents]"

    from agents import Runner
    from agents.run import RunConfig
    from agents.sandbox import SandboxAgent, SandboxRunConfig
    from platinum.openai_agents import PlatinumSandboxClient, PlatinumSandboxClientOptions

    client = PlatinumSandboxClient()          # PT_TOKEN / PT_API_URL from the environment
    agent = SandboxAgent(name="dev", instructions="Work in the sandbox.")
    result = await Runner.run(
        agent, "Write hello.py and run it.",
        run_config=RunConfig(sandbox=SandboxRunConfig(
            client=client,
            options=PlatinumSandboxClientOptions(cpu=2, ram_mb=2048),
        )),
    )

The provider talks to Platinum's own API through :class:`platinum.AsyncPlatinum`
(not the Daytona or E2B compatibility layers). How the SDK's session contract
maps onto it:

- ``exec`` with a timeout up to ``timeouts.exec_sync_max_s`` (80 s) is one
  ``POST /v1/sandboxes/:id/exec``. Platinum's exec holds one HTTP request and
  cannot outlive about 85 s, so a longer timeout, or ``timeout=None`` ("no
  timeout"), runs as a managed process (``POST /processes``) followed by its
  SSE output stream. A guest-side deadline is armed either way, and a deadline
  that fires raises ``ExecTimeoutError``.
- The workspace root is the working directory of every command (Platinum's exec
  has no ``cwd``, so commands are wrapped in ``cd <root>``). Environment
  variables (client options plus the manifest) become the sandbox's own ``env``
  at create, so every exec, process and terminal sees them without putting
  values on a command line. ``resume`` re-applies them with ``PATCH /env``.
- ``read``/``write`` use the filesystem API (``GET``/``PUT /files``). Bounded
  reads are ranged reads, and payloads over the per-request limits are moved
  in parts.
- ``persist_workspace``/``hydrate_workspace`` tar the workspace root in the
  guest and move the archive through the filesystem API.
- PTY sessions (``exec_command`` + ``write_stdin``) are managed processes
  (``pty: true`` when ``tty`` is requested), polled through the offset-addressed
  ``/logs`` read and a long-poll on the process record.
- Exposed ports use ``POST /expose``. The endpoint carries the preview token as
  its query string unless ``expose_public=True``.
- Shutdown deletes the sandbox, or stops it when ``pause_on_exit=True``.
  Platinum's stop keeps memory, processes and disk, and ``resume`` starts a
  stopped sandbox again.

Commands run as root. ``user=`` switches user with ``runuser`` (falling back to
``sudo``), so it works on templates that ship without sudo.

Not supported: cloud bucket mounts (no Platinum mount strategy), and native
snapshot persistence. A Platinum snapshot can only be cloned while the sandbox
that took it still exists, and the SDK deletes that sandbox on shutdown, so
workspace persistence is tar only.
"""

from __future__ import annotations

import asyncio
import io
import logging
import shlex
import time
import uuid
from collections import deque
from collections.abc import AsyncGenerator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Optional, Union, cast
from urllib.parse import urlsplit

try:
    from agents.sandbox.errors import (
        ExecTimeoutError,
        ExecTransportError,
        ExposedPortUnavailableError,
        WorkspaceArchiveReadError,
        WorkspaceArchiveWriteError,
        WorkspaceReadNotFoundError,
        WorkspaceStartError,
        WorkspaceWriteTypeError,
    )
    from agents.sandbox.manifest import Manifest
    from agents.sandbox.session import SandboxSession, SandboxSessionState
    from agents.sandbox.session.base_sandbox_session import BaseSandboxSession
    from agents.sandbox.session.dependencies import Dependencies
    from agents.sandbox.session.manager import Instrumentation
    from agents.sandbox.session.mount_lifecycle import with_ephemeral_mounts_removed
    from agents.sandbox.session.pty_output import collect_pty_output
    from agents.sandbox.session.pty_types import (
        PTY_PROCESSES_MAX,
        PTY_PROCESSES_WARNING,
        PtyExecUpdate,
        allocate_pty_process_id,
        clamp_pty_yield_time_ms,
        process_id_to_prune_from_meta,
        resolve_pty_write_yield_time_ms,
    )
    from agents.sandbox.session.runtime_helpers import (
        RESOLVE_WORKSPACE_PATH_HELPER,
        RuntimeHelperScript,
    )
    from agents.sandbox.session.sandbox_client import BaseSandboxClient, BaseSandboxClientOptions
    from agents.sandbox.session.tar_workspace import shell_tar_exclude_args
    from agents.sandbox.snapshot import SnapshotBase, SnapshotSpec, resolve_snapshot
    from agents.sandbox.types import ExecResult, ExposedPortEndpoint, User
    from agents.sandbox.util.tar_utils import UnsafeTarMemberError, validate_tar_bytes
    from agents.sandbox.workspace_paths import (
        coerce_posix_path,
        posix_path_as_path,
        posix_path_for_error,
        sandbox_path_str,
    )
    from pydantic import BaseModel, Field
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.openai_agents requires the optional `openai-agents` dependency "
        "(Python 3.10+). Install it with: pip install 'platinum-sdk[openai-agents]'"
    ) from _import_error

import httpx

from . import (
    NotFoundError,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    _resource_id_segment,
)
from .aio import AsyncPlatinum, AsyncProcess, AsyncSandbox

__all__ = [
    "DEFAULT_PLATINUM_WORKSPACE_ROOT",
    "PlatinumSandboxClient",
    "PlatinumSandboxClientOptions",
    "PlatinumSandboxSession",
    "PlatinumSandboxSessionState",
    "PlatinumSandboxTimeouts",
]

logger = logging.getLogger(__name__)

BACKEND_ID = "platinum"
DEFAULT_PLATINUM_WORKSPACE_ROOT = "/workspace"

# Platinum's exec has no cwd field. `$1` is the directory, the rest is the argv,
# exec'd so the exit status and signals are the command's own.
_CD_AND_EXEC = 'cd "$1" || exit 1; shift; exec "$@"'
# A managed process gets an open stdin pipe. A one-shot command (and a non-TTY
# exec_command) must see EOF on stdin instead of waiting on a pipe nobody writes.
_EXEC_WITH_NULL_STDIN = 'exec "$@" </dev/null'
# The base session prefixes `sudo -u <user> --`, and Platinum's base template has
# no sudo. Commands run as root, so runuser (util-linux) switches user; sudo
# stays the fallback for templates without runuser.
_SWITCH_USER = (
    'u=$1; shift; '
    'if command -v runuser >/dev/null 2>&1; then exec runuser -u "$u" -- "$@"; fi; '
    'exec sudo -u "$u" -- "$@"'
)

# Request-size limits of the filesystem API (docs/filesystem.md#limits).
# One write's limit: 16 MiB less header room is the smallest cap deployed (the host's vsock proxy on Dev; prod allows
# 128 MiB less 4 KiB). A deployment with another cap answers 413 with its `max_bytes`, and parts shrink to it.
_MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024 - 4096


def _write_limit(error: BaseException) -> Optional[int]:
    """The per-write byte limit a ``413 payload_too_large`` states, if any."""
    body = getattr(error, "body", None)
    limit = body.get("max_bytes") if getattr(error, "status", None) == 413 and isinstance(body, dict) else None
    return limit if isinstance(limit, int) and limit > 0 else None
_MAX_RANGE_READ_BYTES = 50 * 1024 * 1024  # GET /files?offset&limit cap per range
_MAX_EXPOSED_PORTS = 8

_PTY_LOGS_PAGE_BYTES = 1024 * 1024
_PTY_WAIT_SLICE_S = 55.0  # below the control plane's HTTP hold
_PTY_DRAIN_POLL_S = 0.1  # between /logs reads once the process has exited
_MANAGED_EXEC_GRACE_S = 15.0  # client deadline past the guest-side one

_TRANSIENT_HTTP_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})

# The SDK's path-resolution helper: invocation, presence probe, install script.
_RESOLVE_HELPER_PATH = str(RESOLVE_WORKSPACE_PATH_HELPER.install_path)
_RESOLVE_HELPER_PRESENT = RESOLVE_WORKSPACE_PATH_HELPER.present_command()
_RESOLVE_HELPER_INSTALL = RESOLVE_WORKSPACE_PATH_HELPER.install_command()


def _retryable(error: BaseException) -> Optional[bool]:
    """Whether repeating the operation that raised ``error`` is expected to succeed."""
    if not isinstance(error, PlatinumError):
        return None
    if isinstance(error, (PlatinumConnectionError, PlatinumTimeoutError)):
        return True
    hint = error.body.get("retryable") if isinstance(error.body, dict) else None
    if isinstance(hint, bool):
        return hint
    if error.code == "in_progress":  # archiving/migrating: settles on its own
        return True
    if error.status in _TRANSIENT_HTTP_STATUS:
        return True
    if 400 <= error.status < 500:
        return False
    return None


def _refused_before_running(error: BaseException) -> bool:
    """True when the request provably did not start the command: a 4xx refusal
    (other than a request timeout) or a connection that never opened."""
    if isinstance(error, PlatinumConnectionError):
        return isinstance(error.__cause__, (httpx.ConnectError, httpx.ConnectTimeout))
    if isinstance(error, PlatinumError) and not isinstance(error, PlatinumTimeoutError):
        return 400 <= error.status < 500 and error.status != 408
    return False


def _provider_context(error: BaseException, **extra: object) -> dict[str, object]:
    context: dict[str, object] = {"backend": BACKEND_ID, **extra}
    if isinstance(error, PlatinumError):
        context["status"] = error.status
        if error.code:
            context["code"] = error.code
    context["provider_error"] = str(error)[:1000] or type(error).__name__
    return context


def _as_bytes(value: object) -> bytes:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    if isinstance(value, str):
        return value.encode("utf-8", errors="replace")
    return b""


def _sandbox_gone(state: object) -> bool:
    """A sandbox in one of these states can never run again, so resume replaces it."""
    return isinstance(state, str) and (state in ("deleted", "lost") or state.startswith("failed"))


def _endpoint_from_url(url: object) -> Optional[ExposedPortEndpoint]:
    if not isinstance(url, str) or not url:
        return None
    split = urlsplit(url)
    if not split.hostname or split.scheme not in ("http", "https"):
        return None
    tls = split.scheme == "https"
    return ExposedPortEndpoint(
        host=split.hostname,
        port=split.port or (443 if tls else 80),
        tls=tls,
        query=split.query,
    )


class PlatinumSandboxTimeouts(BaseModel):
    """Timeouts, in seconds, for the operations the provider runs on Platinum."""

    model_config = {"frozen": True}

    #: Deadline applied when ``exec`` is called with ``timeout=None``. The
    #: managed-process deadline caps it at 24 h.
    exec_timeout_unbounded_s: float = Field(default=24 * 60 * 60, gt=0, le=24 * 60 * 60)
    #: The longest timeout served by one synchronous ``POST /exec``. A longer
    #: one runs as a managed process. Platinum's exec cannot wait past ~85 s.
    exec_sync_max_s: float = Field(default=80, gt=0, le=85)
    #: The state read behind ``running()``.
    keepalive_s: float = Field(default=10, gt=0)
    #: Small guest commands the provider runs itself (``mkdir``, ``rm``).
    fast_op_s: float = Field(default=30, gt=0)
    #: One filesystem read or write request.
    file_transfer_s: float = Field(default=600, gt=0)
    #: The tar command of ``persist_workspace`` and ``hydrate_workspace``.
    workspace_tar_s: float = Field(default=600, gt=0, le=24 * 60 * 60)
    #: Waiting for a created or started sandbox to reach ``running``, and for a
    #: stop to settle.
    start_s: float = Field(default=120, gt=0)
    #: Best-effort cleanup (temporary archives).
    cleanup_s: float = Field(default=30, gt=0)


def _resolve_timeouts(value: Union[PlatinumSandboxTimeouts, dict[str, object], None]) -> PlatinumSandboxTimeouts:
    if isinstance(value, PlatinumSandboxTimeouts):
        return value
    if value is None:
        return PlatinumSandboxTimeouts()
    return PlatinumSandboxTimeouts.model_validate(value)


class PlatinumSandboxClientOptions(BaseSandboxClientOptions):
    """Options for a new Platinum sandbox. Every field is optional; unset fields
    take the template's or the API's default (``pt-base``)."""

    type: Literal["platinum"] = "platinum"
    #: Template to boot (``pt-base`` when unset).
    template: Optional[str] = None
    cpu: Optional[int] = None
    ram_mb: Optional[int] = None
    disk_gb: Optional[int] = None
    region: Optional[str] = None
    #: Sandbox name, unique among the org's active sandboxes. Defaults to
    #: ``openai-agents-<session id prefix>``.
    name: Optional[str] = None
    #: Environment variables, merged under the manifest's (the manifest wins).
    env: Optional[dict[str, str]] = None
    metadata: Optional[dict[str, Any]] = None
    #: Idle minutes before Platinum stops the sandbox (0 or unset: never).
    auto_stop_minutes: Optional[int] = None
    allow_internet_access: Optional[bool] = None
    #: Platinum egress policy, as accepted by ``sandboxes.create(network=...)``.
    network: Optional[dict[str, Any]] = None
    #: Org secrets the sandbox may spend (names or ids, at most 16). The egress
    #: proxy writes each one into its allowed hosts' request headers, so tools
    #: in the sandbox call those APIs with a key the sandbox never holds.
    secrets: Optional[list[str]] = None
    #: Ports to publish with preview URLs (at most 8).
    exposed_ports: tuple[int, ...] = ()
    #: Publish ``exposed_ports`` without a token.
    expose_public: bool = False
    #: Stop the sandbox on shutdown instead of deleting it. A stopped sandbox
    #: keeps its memory, processes and disk, bills only the disk, and
    #: ``PlatinumSandboxClient.resume`` starts it again.
    pause_on_exit: bool = False
    timeouts: Optional[Union[PlatinumSandboxTimeouts, dict[str, object]]] = None

    def __init__(
        self,
        template: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        region: Optional[str] = None,
        name: Optional[str] = None,
        env: Optional[dict[str, str]] = None,
        metadata: Optional[dict[str, Any]] = None,
        auto_stop_minutes: Optional[int] = None,
        allow_internet_access: Optional[bool] = None,
        network: Optional[dict[str, Any]] = None,
        exposed_ports: tuple[int, ...] = (),
        secrets: Optional[list[str]] = None,
        expose_public: bool = False,
        pause_on_exit: bool = False,
        timeouts: Optional[Union[PlatinumSandboxTimeouts, dict[str, object]]] = None,
        *,
        type: Literal["platinum"] = "platinum",
    ) -> None:
        super().__init__(
            type=type,
            template=template,
            cpu=cpu,
            ram_mb=ram_mb,
            disk_gb=disk_gb,
            region=region,
            name=name,
            env=env,
            metadata=metadata,
            auto_stop_minutes=auto_stop_minutes,
            allow_internet_access=allow_internet_access,
            network=network,
            exposed_ports=exposed_ports,
            secrets=secrets,
            expose_public=expose_public,
            pause_on_exit=pause_on_exit,
            timeouts=timeouts,
        )


class PlatinumSandboxSessionState(SandboxSessionState):
    """Serializable state of a Platinum-backed session. It never holds the API
    token: the client that resumes it brings its own."""

    type: Literal["platinum"] = "platinum"
    sandbox_id: str
    sandbox_name: Optional[str] = None
    template: Optional[str] = None
    cpu: Optional[int] = None
    ram_mb: Optional[int] = None
    disk_gb: Optional[int] = None
    region: Optional[str] = None
    base_env: dict[str, str] = Field(default_factory=dict)
    metadata: Optional[dict[str, Any]] = None
    auto_stop_minutes: Optional[int] = None
    allow_internet_access: Optional[bool] = None
    network: Optional[dict[str, Any]] = None
    secrets: list[str] = Field(default_factory=list)
    expose_public: bool = False
    pause_on_exit: bool = False
    timeouts: PlatinumSandboxTimeouts = Field(default_factory=PlatinumSandboxTimeouts)


@dataclass
class _PlatinumPtyEntry:
    process: AsyncProcess
    tty: bool
    stdout_offset: int = 0
    stderr_offset: int = 0
    output_chunks: deque[bytes] = field(default_factory=deque)
    output_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    output_notify: asyncio.Event = field(default_factory=asyncio.Event)
    output_closed: asyncio.Event = field(default_factory=asyncio.Event)
    last_used: float = field(default_factory=time.monotonic)
    exit_code: Optional[int] = None
    #: The record says the process exited; its output may still be draining.
    exited: bool = False
    #: No read has happened yet. The first collection waits before reading, so a
    #: command that finishes quickly costs one wait and one read.
    fresh: bool = True


class PlatinumSandboxSession(BaseSandboxSession):
    """A session on one Platinum sandbox."""

    state: PlatinumSandboxSessionState

    def __init__(
        self,
        *,
        state: PlatinumSandboxSessionState,
        client: AsyncPlatinum,
        sandbox: Optional[AsyncSandbox] = None,
        backend_fresh: bool = False,
    ) -> None:
        self.state = state
        self._client = client
        self._sandbox = sandbox if sandbox is not None else AsyncSandbox(client, state.sandbox_id)
        self._workspace_root_ready = state.workspace_root_ready
        # Set by the client right after a create that already waited for
        # `running`, so the first start() skips a redundant state read.
        self._backend_fresh = backend_fresh
        self._backend_closed = False
        self._pty_lock = asyncio.Lock()
        self._pty_processes: dict[int, _PlatinumPtyEntry] = {}
        self._reserved_pty_process_ids: set[int] = set()
        #: ``restore`` from the last start this session performed: ``memory``,
        #: ``disk_only`` or ``running`` (None when it did not start the sandbox).
        self.last_restore: Optional[str] = None

    @classmethod
    def from_state(
        cls,
        state: PlatinumSandboxSessionState,
        *,
        client: AsyncPlatinum,
        sandbox: Optional[AsyncSandbox] = None,
        backend_fresh: bool = False,
    ) -> PlatinumSandboxSession:
        return cls(state=state, client=client, sandbox=sandbox, backend_fresh=backend_fresh)

    @property
    def sandbox_id(self) -> str:
        return self.state.sandbox_id

    @property
    def platinum_sandbox(self) -> AsyncSandbox:
        """The Platinum handle, for operations the SDK has no verb for
        (snapshots, metrics, network policy, volumes)."""
        return self._sandbox

    # ── plumbing ──────────────────────────────────────────────────────────

    async def _api(self, method: str, suffix: str, **kwargs: Any) -> Any:
        """One request on this sandbox, through the client its handle is pinned
        to (a regional sandbox answers on its own control plane)."""
        sid = _resource_id_segment(self.state.sandbox_id, "sandbox id")
        return await self._sandbox._c.request(method, f"/v1/sandboxes/{sid}{suffix}", **kwargs)

    def _root(self) -> str:
        return sandbox_path_str(self._workspace_root_path())

    async def _validate_path_access(self, path: Union[Path, str], *, for_write: bool = False) -> Path:
        return await self._validate_remote_path_access(path, for_write=for_write)

    def _runtime_helpers(self) -> tuple[RuntimeHelperScript, ...]:
        return (RESOLVE_WORKSPACE_PATH_HELPER,)

    def _current_runtime_helper_cache_key(self) -> object:
        return self.state.sandbox_id

    # ── lifecycle ─────────────────────────────────────────────────────────

    async def _ensure_running(self) -> None:
        """Bring the sandbox to `running`: start it when it is stopped or
        archived, join a start already in flight."""
        info = await self._sandbox.refresh()
        state = info.get("state")
        if state == "running":
            return
        wait_ms = int(self.state.timeouts.start_s * 1000)
        if state in ("pending", "provisioning"):
            await self._sandbox.wait_state("running", timeout=self.state.timeouts.start_s)
            return
        result = await self._sandbox.start(wait_for_running=True, wait_timeout_ms=wait_ms)
        restore = result.get("restore") if isinstance(result, dict) else None
        self.last_restore = restore if isinstance(restore, str) else None

    async def _ensure_backend_started(self) -> None:
        if self._backend_fresh:
            self._backend_fresh = False
            return
        try:
            await self._ensure_running()
        except PlatinumError as e:
            raise WorkspaceStartError(
                path=self._workspace_root_path(),
                context=_provider_context(e, sandbox_id=self.state.sandbox_id, reason="start_failed"),
                cause=e,
                retryable=_retryable(e),
            ) from e
        self._backend_closed = False

    async def _prepare_backend_workspace(self) -> None:
        root = self._workspace_root_path()
        try:
            result = await self._run(
                ["mkdir", "-p", "--", self._root()], timeout=self.state.timeouts.fast_op_s, cwd=None
            )
        except Exception as e:
            raise WorkspaceStartError(
                path=root,
                context=_provider_context(e, reason="workspace_root_setup_failed"),
                cause=e,
                retryable=getattr(e, "retryable", None),
            ) from e
        if not result.ok():
            raise WorkspaceStartError(
                path=root,
                context={
                    "backend": BACKEND_ID,
                    "reason": "workspace_root_nonzero_exit",
                    "exit_code": result.exit_code,
                    "stderr": result.stderr.decode("utf-8", errors="replace"),
                },
            )
        self._workspace_root_ready = True

    def _mark_workspace_root_ready_from_probe(self) -> None:
        super()._mark_workspace_root_ready_from_probe()
        self._workspace_root_ready = True

    async def running(self) -> bool:
        if self._backend_closed:
            return False
        try:
            info = await asyncio.wait_for(self._sandbox.refresh(), self.state.timeouts.keepalive_s)
        except Exception:
            return False
        return info.get("state") == "running"

    async def _teardown_backend(self) -> None:
        """Delete the sandbox, or stop it under ``pause_on_exit``. Raises on failure."""
        if self._backend_closed:
            return
        try:
            if self.state.pause_on_exit:
                await self._sandbox.stop(
                    wait_for_stopped=True, wait_timeout_ms=int(self.state.timeouts.start_s * 1000)
                )
            else:
                await self._sandbox.delete()
        except NotFoundError:
            pass  # already gone
        self._backend_closed = True

    async def _shutdown_backend(self) -> None:
        try:
            await self._teardown_backend()
        except Exception as e:
            # Left open so client.delete() tries again and raises if it still fails.
            logger.warning(
                "Platinum sandbox %s: %s on shutdown failed: %s",
                self.state.sandbox_id,
                "stop" if self.state.pause_on_exit else "delete",
                e,
            )

    # ── exec ──────────────────────────────────────────────────────────────

    def _prepare_exec_command(
        self,
        *command: Union[str, Path],
        shell: Union[bool, list[str]],
        user: Union[str, User, None],
    ) -> list[str]:
        argv = super()._prepare_exec_command(*command, shell=shell, user=None)
        if user:
            name = user.name if isinstance(user, User) else str(user)
            argv = ["sh", "-c", _SWITCH_USER, "sh", name, *argv]
        return argv

    async def _exec_internal(
        self,
        *command: Union[str, Path],
        timeout: Optional[float] = None,
    ) -> ExecResult:
        argv = [str(part) for part in command]
        if timeout is None and self._is_bounded_helper(argv):
            # The SDK's path-resolution helper runs (twice) on every file
            # operation, without a timeout. It is a short script, so it takes
            # the one-request exec path rather than a managed process.
            timeout = self.state.timeouts.fast_op_s
        cwd = self._root() if self._workspace_root_ready else None
        return await self._run(argv, timeout=timeout, cwd=cwd)

    @staticmethod
    def _is_bounded_helper(argv: list[str]) -> bool:
        if argv and argv[0] == _RESOLVE_HELPER_PATH:
            return True
        command = tuple(argv)
        return command == _RESOLVE_HELPER_PRESENT or command == _RESOLVE_HELPER_INSTALL

    async def _run(self, argv: list[str], *, timeout: Optional[float], cwd: Optional[str]) -> ExecResult:
        if not argv:
            return ExecResult(stdout=b"", stderr=b"", exit_code=0)
        timeouts = self.state.timeouts
        effective = timeouts.exec_timeout_unbounded_s if timeout is None else max(float(timeout), 0.1)
        if effective <= timeouts.exec_sync_max_s:
            return await self._run_sync(argv, timeout_s=effective, cwd=cwd, requested=timeout)
        return await self._run_managed(argv, timeout_s=effective, cwd=cwd, requested=timeout)

    def _exec_transport_error(self, argv: list[str], error: BaseException, **extra: object) -> ExecTransportError:
        return ExecTransportError(
            command=argv,
            context=_provider_context(error, sandbox_id=self.state.sandbox_id, **extra),
            cause=error,
            retryable=_retryable(error),
        )

    async def _run_sync(
        self, argv: list[str], *, timeout_s: float, cwd: Optional[str], requested: Optional[float]
    ) -> ExecResult:
        cmd = argv if cwd is None else ["sh", "-c", _CD_AND_EXEC, "sh", cwd, *argv]
        timeout_ms = max(100, int(timeout_s * 1000))
        try:
            response = await self._api(
                "POST", "/exec", json={"cmd": cmd, "timeout_ms": timeout_ms}, timeout=timeout_s + 15.0
            )
        except PlatinumTimeoutError as e:
            raise ExecTimeoutError(
                command=argv,
                timeout_s=requested,
                context={"backend": BACKEND_ID, "reason": "client_timeout"},
                cause=e,
            ) from e
        except PlatinumError as e:
            if e.code == "exec_timeout":
                raise ExecTimeoutError(
                    command=argv,
                    timeout_s=requested,
                    context=_provider_context(e, reason="exec_budget_exhausted"),
                    cause=e,
                ) from e
            raise self._exec_transport_error(argv, e) from e

        result = response.get("result") if isinstance(response, dict) else None
        if not isinstance(result, dict):
            raise ExecTransportError(
                command=argv,
                context={"backend": BACKEND_ID, "reason": "malformed_exec_response"},
            )
        if result.get("timed_out") is True:
            raise ExecTimeoutError(
                command=argv,
                timeout_s=requested,
                context={
                    "backend": BACKEND_ID,
                    "applied_timeout_ms": response.get("timeout_ms", timeout_ms),
                    "timeout_clamped": bool(response.get("timeout_ms_clamped")),
                },
            )
        stdout = _as_bytes(result.get("stdout"))
        stderr = _as_bytes(result.get("stderr"))
        exit_code = result.get("exit_code")
        if not isinstance(exit_code, int):
            exit_code = 0 if result.get("ok") is not False else 1
        error = result.get("error")
        if result.get("ok") is False and isinstance(error, str) and error and not stderr:
            # The guest could not start the command (exit 127, no stderr of its own).
            stderr = error.encode("utf-8", errors="replace")
        return ExecResult(stdout=stdout, stderr=stderr, exit_code=exit_code)

    async def _run_managed(
        self, argv: list[str], *, timeout_s: float, cwd: Optional[str], requested: Optional[float]
    ) -> ExecResult:
        guest_ms = min(24 * 60 * 60 * 1000, max(1, int(timeout_s * 1000)))
        try:
            process = await self._sandbox.process.start(
                ["sh", "-c", _EXEC_WITH_NULL_STDIN, "sh", *argv], cwd=cwd, timeout_ms=guest_ms
            )
        except PlatinumError as e:
            raise self._exec_transport_error(argv, e, reason="process_start_failed") from e

        stdout = bytearray()
        stderr = bytearray()
        dropped = 0

        async def collect() -> Any:
            nonlocal dropped
            # An async generator: closed explicitly so a cancelled wait releases the connection.
            stream = cast("AsyncGenerator[Any, None]", process.stream(encoding="base64"))
            try:
                async for event in stream:
                    if event.type in ("stdout", "stderr"):
                        dropped += event.dropped
                        (stdout if event.type == "stdout" else stderr).extend(_as_bytes(event.data))
                    elif event.type == "exit":
                        return event
                return None
            finally:
                await stream.aclose()

        try:
            exit_event = await asyncio.wait_for(collect(), timeout=timeout_s + _MANAGED_EXEC_GRACE_S)
        except asyncio.TimeoutError as e:
            await self._kill_quietly(process)
            raise ExecTimeoutError(
                command=argv,
                timeout_s=requested,
                context={"backend": BACKEND_ID, "reason": "client_deadline", "process": process.handle},
                cause=e,
            ) from e
        except PlatinumError as e:
            await self._kill_quietly(process)
            raise self._exec_transport_error(argv, e, reason="process_stream_failed") from e
        except asyncio.CancelledError:
            # The caller gave up: do not leave the command running in the guest.
            asyncio.ensure_future(self._kill_quietly(process))
            raise

        if dropped:
            logger.warning(
                "Platinum sandbox %s: process %s dropped %d output bytes before they were read",
                self.state.sandbox_id,
                process.handle,
                dropped,
            )
        if exit_event is None:
            raise ExecTransportError(
                command=argv,
                context={"backend": BACKEND_ID, "reason": "stream_ended_without_exit", "process": process.handle},
            )
        if exit_event.timed_out:
            raise ExecTimeoutError(
                command=argv,
                timeout_s=requested,
                context={"backend": BACKEND_ID, "reason": "guest_deadline", "process": process.handle},
            )
        exit_code = exit_event.exit_code if exit_event.exit_code is not None else -1
        return ExecResult(stdout=bytes(stdout), stderr=bytes(stderr), exit_code=exit_code)

    async def _kill_quietly(self, process: AsyncProcess) -> None:
        try:
            await asyncio.wait_for(process.kill(), self.state.timeouts.cleanup_s)
        except Exception:
            pass

    async def _cleanup_file(self, path: str) -> None:
        try:
            await self._run(["rm", "-rf", "--", path], timeout=self.state.timeouts.cleanup_s, cwd=None)
        except Exception:
            pass

    # ── files ─────────────────────────────────────────────────────────────

    async def _download(self, path: str) -> bytes:
        """The whole file. Past the single-read limit, it is read in ranges."""
        try:
            data = await self._sandbox.files.read(path, timeout=self.state.timeouts.file_transfer_s)
            return bytes(data)
        except PlatinumError as e:
            if e.status == 413:
                return await self._read_range(path, None)
            raise

    async def _read_range(self, path: str, max_bytes: Optional[int]) -> bytes:
        """Ranged reads from offset 0 until EOF or ``max_bytes``."""
        out = bytearray()
        while max_bytes is None or len(out) < max_bytes:
            limit = _MAX_RANGE_READ_BYTES if max_bytes is None else min(_MAX_RANGE_READ_BYTES, max_bytes - len(out))
            response = await self._api(
                "GET",
                "/files",
                query={"path": path, "offset": len(out), "limit": limit},
                raw_response=True,
                timeout=self.state.timeouts.file_transfer_s,
            )
            chunk = response.content
            out.extend(chunk)
            if response.headers.get("x-pt-eof") == "true" or len(chunk) < limit:
                break
        return bytes(out)

    async def _upload(self, path: str, data: bytes) -> None:
        """Write ``data`` to ``path``. A payload past one request's limit is
        uploaded in parts and joined in the guest."""
        timeout = self.state.timeouts.file_transfer_s
        # One request per part, never files.write(): that splits a large body itself, and this
        # method already sizes its parts (to the limit a 413 states) and joins them under /tmp.
        part_size = _MAX_UPLOAD_PART_BYTES
        if len(data) <= part_size:
            try:
                await self._sandbox.files._put_once(path, data, timeout, False)
                return
            except PlatinumError as e:
                limit = _write_limit(e)
                if limit is None or limit >= len(data):
                    raise
                part_size = limit
        parts_dir = f"/tmp/openai-agents-upload-{uuid.uuid4().hex}"
        try:
            offset = index = 0
            while offset < len(data):
                chunk = data[offset : offset + part_size]
                try:
                    await self._sandbox.files._put_once(f"{parts_dir}/part-{index:06d}", chunk, timeout, False)
                except PlatinumError as e:
                    # A deployment with a lower per-write cap says so: retry this part smaller.
                    limit = _write_limit(e)
                    if limit is None or limit >= len(chunk):
                        raise
                    part_size = limit
                    continue
                offset += len(chunk)
                index += 1
            script = 'mkdir -p -- "$(dirname -- "$1")" && cat "$2"/part-* > "$1"'
            result = await self._run(["sh", "-c", script, "sh", path, parts_dir], timeout=timeout, cwd=None)
            if not result.ok():
                raise WorkspaceArchiveWriteError(
                    path=Path(path),
                    context={
                        "backend": BACKEND_ID,
                        "reason": "join_parts_failed",
                        "exit_code": result.exit_code,
                        "stderr": result.stderr.decode("utf-8", errors="replace"),
                    },
                )
        finally:
            await self._cleanup_file(parts_dir)

    async def read(self, path: Union[Path, str], *, user: Union[str, User, None] = None) -> io.IOBase:
        error_path = posix_path_as_path(coerce_posix_path(path))
        if user is not None:
            workspace_path = await self._check_read_with_exec(path, user=user)
        else:
            workspace_path = await self._validate_path_access(path)
        try:
            data = await self._download(sandbox_path_str(workspace_path))
        except NotFoundError as e:
            if e.code == "path_not_found":
                raise WorkspaceReadNotFoundError(path=error_path, cause=e) from e
            raise WorkspaceArchiveReadError(
                path=error_path, context=_provider_context(e), cause=e, retryable=False
            ) from e
        except PlatinumError as e:
            raise WorkspaceArchiveReadError(
                path=error_path, context=_provider_context(e), cause=e, retryable=_retryable(e)
            ) from e
        return io.BytesIO(data)

    async def _read_bounded(self, path: Path, *, max_bytes: int) -> bytes:
        workspace_path = await self._validate_path_access(path)
        try:
            return await self._read_range(sandbox_path_str(workspace_path), max_bytes)
        except NotFoundError as e:
            if e.code == "path_not_found":
                raise WorkspaceReadNotFoundError(path=path) from None
            raise WorkspaceArchiveReadError(path=path, retryable=False) from None
        except PlatinumError as e:
            raise WorkspaceArchiveReadError(path=path, retryable=_retryable(e)) from None

    async def write(
        self,
        path: Union[Path, str],
        data: io.IOBase,
        *,
        user: Union[str, User, None] = None,
    ) -> None:
        error_path = posix_path_as_path(coerce_posix_path(path))
        if user is not None:
            await self._check_write_with_exec(path, user=user)
        payload = data.read()
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        if not isinstance(payload, (bytes, bytearray)):
            raise WorkspaceWriteTypeError(path=error_path, actual_type=type(payload).__name__)
        workspace_path = await self._validate_path_access(path, for_write=True)
        try:
            await self._upload(sandbox_path_str(workspace_path), bytes(payload))
        except WorkspaceArchiveWriteError:
            raise
        except Exception as e:
            raise WorkspaceArchiveWriteError(
                path=workspace_path, context=_provider_context(e), cause=e, retryable=_retryable(e)
            ) from e

    # ── workspace persistence ─────────────────────────────────────────────

    async def persist_workspace(self) -> io.IOBase:
        return await with_ephemeral_mounts_removed(
            self,
            self._persist_workspace_tar,
            error_path=self._workspace_root_path(),
            error_cls=WorkspaceArchiveReadError,
            operation_error_context_key="snapshot_error_before_remount_corruption",
        )

    async def _persist_workspace_tar(self) -> io.IOBase:
        root = self._root()
        error_root = posix_path_for_error(root)
        tar_path = f"/tmp/openai-agents-persist-{self.state.session_id.hex}.tar"
        excludes = " ".join(shell_tar_exclude_args(self._persist_workspace_skip_relpaths()))
        script = f"tar {excludes} -C {shlex.quote(root)} -cf {shlex.quote(tar_path)} ."
        try:
            result = await self._run(["sh", "-c", script], timeout=self.state.timeouts.workspace_tar_s, cwd=None)
            if not result.ok():
                raise WorkspaceArchiveReadError(
                    path=error_root,
                    context={
                        "backend": BACKEND_ID,
                        "reason": "tar_failed",
                        "exit_code": result.exit_code,
                        "stderr": result.stderr.decode("utf-8", errors="replace"),
                    },
                    retryable=False,
                )
            raw = await self._download(tar_path)
        except WorkspaceArchiveReadError:
            raise
        except Exception as e:
            raise WorkspaceArchiveReadError(
                path=error_root, context=_provider_context(e), cause=e, retryable=_retryable(e)
            ) from e
        finally:
            await self._cleanup_file(tar_path)
        return io.BytesIO(raw)

    async def hydrate_workspace(self, data: io.IOBase) -> None:
        root = self._root()
        error_root = posix_path_for_error(root)
        raw = data.read()
        if isinstance(raw, str):
            raw = raw.encode("utf-8")
        if not isinstance(raw, (bytes, bytearray)):
            raise WorkspaceWriteTypeError(path=error_root, actual_type=type(raw).__name__)
        raw = bytes(raw)
        try:
            validate_tar_bytes(raw, allow_external_symlink_targets=False)
        except UnsafeTarMemberError as e:
            raise WorkspaceArchiveWriteError(
                path=error_root,
                context={
                    "backend": BACKEND_ID,
                    "reason": "unsafe_or_invalid_tar",
                    "member": e.member,
                    "detail": str(e),
                },
                cause=e,
            ) from e

        tar_path = f"/tmp/openai-agents-hydrate-{self.state.session_id.hex}.tar"
        script = f"mkdir -p -- {shlex.quote(root)} && tar -C {shlex.quote(root)} -xf {shlex.quote(tar_path)}"
        try:
            await self._upload(tar_path, raw)
            result = await self._run(["sh", "-c", script], timeout=self.state.timeouts.workspace_tar_s, cwd=None)
            if not result.ok():
                raise WorkspaceArchiveWriteError(
                    path=error_root,
                    context={
                        "backend": BACKEND_ID,
                        "reason": "tar_extract_failed",
                        "exit_code": result.exit_code,
                        "stderr": result.stderr.decode("utf-8", errors="replace"),
                    },
                )
            self._workspace_root_ready = True
        except WorkspaceArchiveWriteError:
            raise
        except Exception as e:
            raise WorkspaceArchiveWriteError(
                path=error_root, context=_provider_context(e), cause=e, retryable=_retryable(e)
            ) from e
        finally:
            await self._cleanup_file(tar_path)

    # ── exposed ports ─────────────────────────────────────────────────────

    async def _resolve_exposed_port(self, port: int) -> ExposedPortEndpoint:
        # Each call mints a fresh preview token (the default token TTL is a day),
        # so an endpoint resolved late in a long session still works.
        try:
            response = await self._sandbox.expose(port, public=True if self.state.expose_public else None)
        except PlatinumError as e:
            raise ExposedPortUnavailableError(
                port=port,
                exposed_ports=self.state.exposed_ports,
                reason="backend_unavailable",
                context=_provider_context(e, detail="expose_failed"),
                cause=e,
                retryable=_retryable(e),
            ) from e
        endpoint = _endpoint_from_url(response.get("url") if isinstance(response, dict) else None)
        if endpoint is None:
            raise ExposedPortUnavailableError(
                port=port,
                exposed_ports=self.state.exposed_ports,
                reason="backend_unavailable",
                context={"backend": BACKEND_ID, "detail": "invalid_preview_url"},
            )
        return endpoint

    # ── PTY sessions (managed processes) ──────────────────────────────────

    def supports_pty(self) -> bool:
        return True

    async def pty_exec_start(
        self,
        *command: Union[str, Path],
        timeout: Optional[float] = None,
        shell: Union[bool, list[str]] = True,
        user: Union[str, User, None] = None,
        tty: bool = False,
        yield_time_s: Optional[float] = None,
        max_output_tokens: Optional[int] = None,
    ) -> PtyExecUpdate:
        argv = self._prepare_exec_command(*command, shell=shell, user=user)
        if not tty:
            argv = ["sh", "-c", _EXEC_WITH_NULL_STDIN, "sh", *argv]
        cwd = self._root() if self._workspace_root_ready else None
        guest_ms = min(24 * 60 * 60 * 1000, int(timeout * 1000)) if timeout and timeout > 0 else None
        try:
            process = await self._sandbox.process.start(argv, cwd=cwd, pty=True if tty else None, timeout_ms=guest_ms)
        except PlatinumError as e:
            raise ExecTransportError(
                command=[str(part) for part in command],
                context=_provider_context(
                    e,
                    sandbox_id=self.state.sandbox_id,
                    reason="process_start_failed",
                    # exec_command falls back to one-shot exec only when the
                    # command provably did not start.
                    retry_safe=_refused_before_running(e),
                ),
                cause=e,
                retryable=_retryable(e),
            ) from e

        entry = _PlatinumPtyEntry(process=process, tty=tty)
        registered = False
        pruned: Optional[_PlatinumPtyEntry] = None
        try:
            async with self._pty_lock:
                process_id = allocate_pty_process_id(self._reserved_pty_process_ids)
                self._reserved_pty_process_ids.add(process_id)
                pruned = self._prune_pty_processes_if_needed()
                self._pty_processes[process_id] = entry
                process_count = len(self._pty_processes)
                registered = True
        finally:
            if not registered:
                await self._kill_quietly(process)

        if pruned is not None:
            await self._terminate_pty_entry(pruned)
        if process_count >= PTY_PROCESSES_WARNING:
            logger.warning("PTY process count reached warning threshold: %s active sessions", process_count)

        yield_time_ms = 10_000 if yield_time_s is None else int(yield_time_s * 1000)
        output, original_token_count, output_closed = await self._collect_pty_output(
            entry=entry,
            yield_time_ms=clamp_pty_yield_time_ms(yield_time_ms),
            max_output_tokens=max_output_tokens,
        )
        return await self._finalize_pty_update(
            process_id=process_id,
            entry=entry,
            output=output,
            original_token_count=original_token_count,
            output_closed=output_closed,
        )

    async def pty_write_stdin(
        self,
        *,
        session_id: int,
        chars: str,
        yield_time_s: Optional[float] = None,
        max_output_tokens: Optional[int] = None,
    ) -> PtyExecUpdate:
        async with self._pty_lock:
            entry = self._resolve_pty_session_entry(pty_processes=self._pty_processes, session_id=session_id)

        if chars:
            if not entry.tty:
                raise RuntimeError("stdin is not available for this process")
            try:
                await entry.process.stdin(chars)
            except PlatinumError as e:
                raise ExecTransportError(
                    command=("write_stdin", str(session_id)),
                    context=_provider_context(e, sandbox_id=self.state.sandbox_id, process=entry.process.handle),
                    cause=e,
                    retryable=_retryable(e),
                ) from e
            await asyncio.sleep(0.1)

        yield_time_ms = 250 if yield_time_s is None else int(yield_time_s * 1000)
        output, original_token_count, output_closed = await self._collect_pty_output(
            entry=entry,
            yield_time_ms=resolve_pty_write_yield_time_ms(yield_time_ms=yield_time_ms, input_empty=chars == ""),
            max_output_tokens=max_output_tokens,
        )
        entry.last_used = time.monotonic()
        return await self._finalize_pty_update(
            process_id=session_id,
            entry=entry,
            output=output,
            original_token_count=original_token_count,
            output_closed=output_closed,
        )

    async def pty_terminate_all(self) -> None:
        async with self._pty_lock:
            entries = list(self._pty_processes.values())
            self._pty_processes.clear()
            self._reserved_pty_process_ids.clear()
        for entry in entries:
            await self._terminate_pty_entry(entry)

    async def _collect_pty_output(
        self,
        *,
        entry: _PlatinumPtyEntry,
        yield_time_ms: int,
        max_output_tokens: Optional[int],
    ) -> tuple[bytes, Optional[int], bool]:
        async def poll_output(_deadline: float) -> None:
            if entry.fresh:
                entry.fresh = False
                return
            await self._poll_pty_logs(entry)

        async def settle_output() -> None:
            await self._poll_pty_logs(entry)

        async def wait_for_output(remaining_s: float) -> None:
            await self._wait_pty_exit(entry, remaining_s)

        return await collect_pty_output(
            output_chunks=entry.output_chunks,
            output_lock=entry.output_lock,
            output_notify=entry.output_notify,
            is_done=entry.output_closed.is_set,
            yield_time_ms=yield_time_ms,
            max_output_tokens=max_output_tokens,
            poll_output=poll_output,
            settle_output=settle_output,
            wait_for_output=wait_for_output,
        )

    async def _poll_pty_logs(self, entry: _PlatinumPtyEntry) -> None:
        """Read everything new from the offset-addressed ``/logs``, and close the
        entry once the process has exited and its output is drained."""
        if entry.output_closed.is_set():
            return
        entry.fresh = False
        for _ in range(64):  # a burst is read page by page; the bound keeps one poll finite
            try:
                logs = await entry.process.logs(
                    stdout_offset=entry.stdout_offset,
                    stderr_offset=entry.stderr_offset,
                    limit=_PTY_LOGS_PAGE_BYTES,
                    encoding="base64",
                )
            except NotFoundError:
                # The record outlived its retention window: the process is long gone.
                await self._close_pty_entry(entry, entry.exit_code if entry.exit_code is not None else -1)
                return
            except PlatinumError as e:
                logger.debug("Platinum sandbox %s: process log read failed: %s", self.state.sandbox_id, e)
                return
            stdout = _as_bytes(logs.stdout)
            stderr = _as_bytes(logs.stderr)
            chunk = b""
            if logs.stdout_dropped or logs.stderr_dropped:
                chunk += f"\n[{logs.stdout_dropped + logs.stderr_dropped} bytes of output dropped]\n".encode()
            chunk += stdout + stderr
            if chunk:
                async with entry.output_lock:
                    entry.output_chunks.append(chunk)
                entry.output_notify.set()
            entry.stdout_offset = logs.stdout_offset
            entry.stderr_offset = logs.stderr_offset
            page_full = len(stdout) >= _PTY_LOGS_PAGE_BYTES or len(stderr) >= _PTY_LOGS_PAGE_BYTES
            if logs.running:
                if not page_full:
                    return
                continue
            entry.exited = True
            if logs.drained is not False and not page_full:
                await self._close_pty_entry(entry, logs.exit_code if logs.exit_code is not None else -1)
                return
            if not page_full:
                return  # exited, output pumps still draining: the next poll finishes it

    async def _close_pty_entry(self, entry: _PlatinumPtyEntry, exit_code: int) -> None:
        entry.exit_code = exit_code
        entry.exited = True
        # Wait behind appends already holding the lock before publishing the close.
        async with entry.output_lock:
            pass
        entry.output_closed.set()
        entry.output_notify.set()

    async def _wait_pty_exit(self, entry: _PlatinumPtyEntry, remaining_s: float) -> None:
        """Wait until the process exits or ``remaining_s`` passes, with one
        long-poll on the process record rather than a polling loop."""
        if remaining_s <= 0:
            return
        if entry.exited:
            await asyncio.sleep(min(remaining_s, _PTY_DRAIN_POLL_S))
            return
        wait_ms = int(min(remaining_s, _PTY_WAIT_SLICE_S) * 1000)
        if wait_ms < 20:
            await asyncio.sleep(remaining_s)
            return
        handle = _resource_id_segment(entry.process.handle, "process handle")
        try:
            record = await self._api(
                "GET", f"/processes/{handle}", query={"wait_ms": wait_ms}, timeout=wait_ms / 1000.0 + 10.0
            )
        except NotFoundError:
            entry.exited = True
            return
        except PlatinumError as e:
            logger.debug("Platinum sandbox %s: process wait failed: %s", self.state.sandbox_id, e)
            await asyncio.sleep(min(remaining_s, 0.25))
            return
        if isinstance(record, dict) and record.get("running") is False:
            entry.exited = True

    async def _finalize_pty_update(
        self,
        *,
        process_id: int,
        entry: _PlatinumPtyEntry,
        output: bytes,
        original_token_count: Optional[int],
        output_closed: bool,
    ) -> PtyExecUpdate:
        exit_code = entry.exit_code if output_closed else None
        live_process_id: Optional[int] = process_id
        if exit_code is not None:
            async with self._pty_lock:
                self._pty_processes.pop(process_id, None)
                self._reserved_pty_process_ids.discard(process_id)
            live_process_id = None
        return PtyExecUpdate(
            process_id=live_process_id,
            output=output,
            exit_code=exit_code,
            original_token_count=original_token_count,
        )

    def _prune_pty_processes_if_needed(self) -> Optional[_PlatinumPtyEntry]:
        if len(self._pty_processes) < PTY_PROCESSES_MAX:
            return None
        meta = [
            (process_id, entry.last_used, entry.output_closed.is_set())
            for process_id, entry in self._pty_processes.items()
        ]
        process_id = process_id_to_prune_from_meta(meta)
        if process_id is None:
            return None
        self._reserved_pty_process_ids.discard(process_id)
        return self._pty_processes.pop(process_id, None)

    async def _terminate_pty_entry(self, entry: _PlatinumPtyEntry) -> None:
        if entry.output_closed.is_set() or entry.exited:
            return
        await self._kill_quietly(entry.process)


class PlatinumSandboxClient(BaseSandboxClient[Optional[PlatinumSandboxClientOptions]]):
    """Creates, resumes and deletes Platinum-backed sandbox sessions.

    ``token`` and ``api_url`` fall back to ``PT_TOKEN`` and ``PT_API_URL``, as
    for :class:`platinum.AsyncPlatinum`. Pass ``client=`` to share an existing
    ``AsyncPlatinum``; this client then leaves closing it to you.
    """

    backend_id = BACKEND_ID
    supports_default_options = True

    def __init__(
        self,
        *,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        client: Optional[AsyncPlatinum] = None,
        instrumentation: Optional[Instrumentation] = None,
        dependencies: Optional[Dependencies] = None,
    ) -> None:
        if client is not None:
            self._platinum = client
            self._owns_client = False
        else:
            self._platinum = AsyncPlatinum(token=token, api_url=api_url)
            self._owns_client = True
        self._instrumentation = instrumentation if instrumentation is not None else Instrumentation()
        self._dependencies = dependencies

    @property
    def platinum(self) -> AsyncPlatinum:
        return self._platinum

    async def close(self) -> None:
        """Close the HTTP client, if this object created it."""
        if self._owns_client:
            await self._platinum.aclose()

    async def __aenter__(self) -> PlatinumSandboxClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.close()

    async def _create_backend(
        self,
        state: PlatinumSandboxSessionState,
        *,
        env: dict[str, str],
        name: Optional[str],
    ) -> AsyncSandbox:
        expose = [
            {"port": port, "public": True} if state.expose_public else {"port": port}
            for port in state.exposed_ports
        ]
        metadata = {**(state.metadata or {}), "openai_agents_session_id": state.session_id.hex}
        try:
            return await self._platinum.sandboxes.create(
                template=state.template,
                name=name,
                cpu=state.cpu,
                ram_mb=state.ram_mb,
                disk_gb=state.disk_gb,
                region=state.region,
                env=env or None,
                metadata=metadata,
                auto_stop_minutes=state.auto_stop_minutes,
                allow_internet_access=state.allow_internet_access,
                network=state.network,
                secrets=list(state.secrets) or None,
                expose=expose or None,
                wait_for_running=True,
                wait_timeout_ms=int(state.timeouts.start_s * 1000),
            )
        except PlatinumError as e:
            # A wait that failed after the create succeeded still made a
            # sandbox: its record is the error body. Do not leave it running.
            orphan = e.body.get("id") if e.status == 0 and isinstance(e.body, dict) else None
            if isinstance(orphan, str) and orphan.startswith("sbx_"):
                try:
                    await self._platinum.sandboxes.delete(orphan)
                except Exception as cleanup_error:
                    logger.warning("Platinum sandbox %s: cleanup after failed create failed: %s", orphan, cleanup_error)
            raise

    async def create(
        self,
        *,
        snapshot: Union[SnapshotSpec, SnapshotBase, None] = None,
        manifest: Optional[Manifest] = None,
        options: Optional[PlatinumSandboxClientOptions] = None,
    ) -> SandboxSession:
        if options is None:
            options = PlatinumSandboxClientOptions()
        if not isinstance(options, PlatinumSandboxClientOptions):
            raise TypeError("PlatinumSandboxClient.create expects PlatinumSandboxClientOptions")
        manifest = manifest if manifest is not None else Manifest(root=DEFAULT_PLATINUM_WORKSPACE_ROOT)
        self._validate_manifest_for_create(manifest)
        if len(options.exposed_ports) > _MAX_EXPOSED_PORTS:
            raise ValueError(f"Platinum exposes at most {_MAX_EXPOSED_PORTS} ports per sandbox")
        if any(not 1 <= port <= 65535 for port in options.exposed_ports):
            raise ValueError("exposed_ports must be TCP ports (1-65535)")

        session_id = uuid.uuid4()
        name = options.name or f"openai-agents-{session_id.hex[:12]}"
        base_env = dict(options.env or {})
        env = {**base_env, **(await manifest.environment.resolve())}
        state = PlatinumSandboxSessionState(
            session_id=session_id,
            manifest=manifest,
            snapshot=resolve_snapshot(snapshot, str(session_id)),
            sandbox_id="",
            sandbox_name=name,
            template=options.template,
            cpu=options.cpu,
            ram_mb=options.ram_mb,
            disk_gb=options.disk_gb,
            region=options.region,
            base_env=base_env,
            metadata=options.metadata,
            auto_stop_minutes=options.auto_stop_minutes,
            allow_internet_access=options.allow_internet_access,
            network=options.network,
            secrets=list(options.secrets or []),
            exposed_ports=options.exposed_ports,
            expose_public=options.expose_public,
            pause_on_exit=options.pause_on_exit,
            timeouts=_resolve_timeouts(options.timeouts),
        )
        sandbox = await self._create_backend(state, env=env, name=name)
        state.sandbox_id = sandbox.id
        inner = PlatinumSandboxSession.from_state(state, client=self._platinum, sandbox=sandbox, backend_fresh=True)
        return self._wrap_session(inner, instrumentation=self._instrumentation)

    async def delete(self, session: SandboxSession) -> SandboxSession:
        """Shut the session down: delete its sandbox, or stop it under
        ``pause_on_exit``. Raises if Platinum refuses, so a sandbox that is
        still billing does not go unnoticed."""
        inner = session._inner
        if not isinstance(inner, PlatinumSandboxSession):
            raise TypeError("PlatinumSandboxClient.delete expects a PlatinumSandboxSession")
        await inner.shutdown()
        if not inner._backend_closed:
            await inner._teardown_backend()
        return session

    async def resume(self, state: SandboxSessionState) -> SandboxSession:
        """Reattach to ``state.sandbox_id``. A stopped or archived sandbox is
        started when the session starts, with its workspace (and, after a stop
        that saved memory, its processes) intact. A sandbox that no longer
        exists, or can never run again, is replaced by a new one, whose
        workspace the session restores from ``state.snapshot``."""
        if not isinstance(state, PlatinumSandboxSessionState):
            raise TypeError("PlatinumSandboxClient.resume expects a PlatinumSandboxSessionState")
        state.assert_path_grants_rebound()
        env = {**state.base_env, **(await state.manifest.environment.resolve())}

        sandbox: Optional[AsyncSandbox] = None
        if state.sandbox_id:
            try:
                record = await self._platinum.sandboxes.get(state.sandbox_id)
            except NotFoundError:
                record = None
            if record is not None and not _sandbox_gone(record.get("state")):
                sandbox = AsyncSandbox(
                    self._platinum._for_origin(record.get("api_url")),
                    record["id"],
                    name=record.get("name"),
                    host_id=record.get("hostId"),
                )

        if sandbox is not None:
            if env:
                # Values resolved now (a rotated secret, say) replace the ones
                # the sandbox was created with. Not fatal: the create-time
                # values still apply.
                try:
                    await sandbox.set_env(dict(env))
                except PlatinumError as e:
                    logger.warning("Platinum sandbox %s: env refresh on resume failed: %s", sandbox.id, e)
            inner = PlatinumSandboxSession.from_state(state, client=self._platinum, sandbox=sandbox)
            inner._set_start_state_preserved(True, system=True)
            return self._wrap_session(inner, instrumentation=self._instrumentation)

        name = state.sandbox_name
        try:
            sandbox = await self._create_backend(state, env=env, name=name)
        except PlatinumError as e:
            if e.code != "name_taken" or not name:
                raise
            name = f"{name}-{uuid.uuid4().hex[:6]}"
            sandbox = await self._create_backend(state, env=env, name=name)
        state.sandbox_id = sandbox.id
        state.sandbox_name = name
        state.workspace_root_ready = False
        inner = PlatinumSandboxSession.from_state(state, client=self._platinum, sandbox=sandbox, backend_fresh=True)
        inner._set_start_state_preserved(False, system=False)
        return self._wrap_session(inner, instrumentation=self._instrumentation)

    def deserialize_session_state(self, payload: dict[str, object]) -> SandboxSessionState:
        return self._deserialize_session_state_payload(payload, PlatinumSandboxSessionState)
