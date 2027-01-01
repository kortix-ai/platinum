"""Platinum sandbox backend for LangChain Deep Agents (``deepagents``).

Give a deep agent a Platinum microVM to work in::

    pip install "platinum-sdk[deepagents]"

    from deepagents import create_deep_agent
    from platinum.deepagents import PlatinumSandbox

    with PlatinumSandbox.create(cpu=2, ram_mb=2048) as backend:   # PT_TOKEN / PT_API_URL
        agent = create_deep_agent(model=model, backend=backend)
        agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})

or wrap a sandbox you already have, as the other Deep Agents providers do::

    sbx = Platinum().sandboxes.create(template="pt-base", wait_for_running=True)
    backend = PlatinumSandbox(sandbox=sbx)

:class:`PlatinumSandbox` subclasses Deep Agents' ``BaseSandbox``, so the
agent's ``execute``, ``ls``, ``read_file``, ``write_file``, ``edit_file``,
``glob`` and ``grep`` tools all run inside the sandbox. It talks to Platinum's
own API through :class:`platinum.Platinum`:

- ``execute`` runs the command with ``bash -c`` (``sh -c`` on a template
  without bash). A timeout up to 80 s is one ``POST /v1/sandboxes/:id/exec``;
  a longer one, or ``timeout=0`` (no timeout), runs as a managed process whose
  output is streamed. Platinum's exec holds one HTTP request and cannot wait
  past about 85 s. Either way the deadline is enforced in the guest, which
  kills the command's process group. A timed-out command returns exit code 124
  with the output it printed before the deadline.
- The output is stdout followed by stderr. The output of commands you or the
  agent run is cut at ``max_output_bytes`` (1 MiB by default) and flagged
  ``truncated``. The file operations ``BaseSandbox`` builds on ``execute``
  bound their own output, so they are not cut, and they always take the
  one-request path. On the managed-process path the guest keeps only the last
  256 KiB of each output stream for the reader, so a command that prints
  faster than the stream reads would lose the start of its output. The command
  therefore runs under a small ``python3`` relay that also spools the first
  ``max_output_bytes`` of each stream to ``/tmp``, and output the stream missed
  is read back from there. On a template without ``python3`` the output then
  begins with a line saying how many bytes were lost.
- ``upload_files``/``download_files`` use the filesystem API
  (``PUT``/``GET /v1/sandboxes/:id/files``). Uploads create parent
  directories. Files past one request's limit move in parts (uploads, sized
  to the limit a ``413`` states) or ranges (downloads).
- A sandbox that is stopped or archived (``auto_stop_minutes``, or a stop from
  elsewhere) is started again on the next command or file operation.

Commands run as the template's user (root on ``pt-base``), in the template's
working directory (``/`` on ``pt-base``) unless ``workdir`` is set.
``import platinum`` never imports this module or ``deepagents``.

:class:`PlatinumSandboxProvider` is the ``platinum`` provider of the Deep Agents
CLI (``dcode``), registered under its ``deepagents_code.sandbox_providers``
entry point, so ``dcode --sandbox platinum`` runs the agent's tools in a new
Platinum sandbox and deletes it on exit.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
import inspect
import logging
import os
import time
import uuid
from collections.abc import Generator
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Callable, Optional, TypeVar, cast

try:
    from deepagents.backends.protocol import (
        FILE_NOT_FOUND,
        INVALID_PATH,
        IS_DIRECTORY,
        PERMISSION_DENIED,
        ExecuteResponse,
        FileDownloadResponse,
        FileUploadResponse,
    )
    from deepagents.backends.sandbox import BaseSandbox
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.deepagents requires the optional `deepagents` dependency "
        "(Python 3.11+). Install it with: pip install 'platinum-sdk[deepagents]'"
    ) from _import_error

from . import (
    NotFoundError,
    Platinum,
    PlatinumError,
    PlatinumTimeoutError,
    ProcessEvent,
    Sandbox,
    _resource_id_segment,
)

__all__ = [
    "CLI_WORKDIR",
    "DEFAULT_MAX_OUTPUT_BYTES",
    "DEFAULT_TIMEOUT",
    "TIMEOUT_EXIT_CODE",
    "PlatinumSandbox",
    "PlatinumSandboxProvider",
]

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: Seconds a command may run when ``execute`` is called without a timeout.
DEFAULT_TIMEOUT = 30 * 60
#: Bytes of output ``execute`` returns before it cuts the rest. Deep Agents'
#: middleware moves a large tool result to a file the agent can page through,
#: so this only bounds memory and transfer.
DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
#: Exit code of a command that hit its deadline (as ``timeout(1)`` reports it).
TIMEOUT_EXIT_CODE = 124

# The longest timeout one POST /exec serves; beyond it, a managed process.
_EXEC_MAX_S = 80
# The budget of the commands BaseSandbox runs for its file operations (ls,
# read, write, edit, delete, grep, glob). They are short scripts that bound
# their own output, so they take the one-request path and are never cut.
_FILE_OP_TIMEOUT_S = _EXEC_MAX_S
# Client-side slack past the guest-side deadline, so the guest answers first.
_EXEC_HTTP_GRACE_S = 15.0
_PROCESS_GRACE_S = 15.0
_STREAM_MAX_SECONDS = 1800  # the server's own cap on one stream connection
# Memory bound for output nobody asked to cut (file operations on the managed path).
_MAX_CAPTURE_BYTES = 16 * 1024 * 1024

# Request-size limits of the filesystem API. One PUT /files is capped by the
# host proxy (PT_VSOCK_RPC_PROXY_MAX_REQUEST_BYTES less 4 KiB of header room:
# 128 MiB by default since #4466, 16 MiB on older control planes); a deployment
# with another cap answers 413 with its `max_bytes`, and uploads shrink their
# parts to it. Parts stay at 16 MiB, which every deployment takes.
_MAX_UPLOAD_PART_BYTES = 16 * 1024 * 1024 - 4096
_MAX_RANGE_READ_BYTES = 50 * 1024 * 1024  # GET /files?offset&limit cap per range
_UPLOAD_PARTS_ROOT = "/tmp"  # where the parts of a large upload wait for the join

# Platinum's exec has no cwd and no shell choice. $1 is the working directory
# ("" for the template's own), $2 the command. bash when the template has it,
# because agents write bash; stdin is /dev/null so nothing waits on a pipe.
_RUN_SCRIPT = (
    'if [ -n "$1" ]; then mkdir -p -- "$1" && cd -- "$1" || exit 1; fi; '
    'if command -v bash >/dev/null 2>&1; then exec bash -c "$2" </dev/null; fi; '
    'exec sh -c "$2" </dev/null'
)
_JOIN_PARTS_SCRIPT = 'mkdir -p -- "$(dirname -- "$1")" && cat "$2"/part-* > "$1"'

# The managed-process path. The guest keeps the last 256 KiB of each output
# stream of a managed process, so output printed faster than the stream reads
# it is lost; a 500 KiB burst before the stream attaches loses half. The
# command therefore runs under _RELAY_SCRIPT, which passes its output through
# unchanged and also spools the first `cap` bytes of each stream to a file, so
# what the stream missed can be read back. Without python3 the command runs as
# before, unspooled. $1 is the relay, $2 _RUN_SCRIPT; then the spool directory,
# the cap, the spool-keeping threshold, the working directory and the command.
_MANAGED_SCRIPT = (
    'relay=$1 run=$2; shift 2; '
    'if command -v python3 >/dev/null 2>&1; then exec python3 -I -S -c "$relay" "$run" "$@"; fi; '
    'exec sh -c "$run" sh "$4" "$5"'
)
# A stream no longer than this cannot have lost bytes to the guest's 256 KiB
# ring, so the relay removes its spool when both streams stayed under it.
_SPOOL_KEEP_BYTES = 128 * 1024
_SPOOL_ROOT = "/tmp"
# Plain Python 3 for any python3 a template has, on os primitives only (it
# starts in ~15 ms; `subprocess` alone costs ~25 ms more). Once the command
# exits, the relay reads what is left in the pipes and stops at the first
# 50 ms of quiet, or after a second if background children keep writing.
_RELAY_SCRIPT = """\
import os, select, signal, sys, time
run, spool, cap, keep, workdir, command = sys.argv[1:7]
cap, keep = int(cap), int(keep)
files = {}
try:
    os.mkdir(spool, 0o700)
    for n in (1, 2):
        files[n] = os.open(spool + "/" + str(n), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
except OSError:
    files = {}
out_r, out_w = os.pipe()
err_r, err_w = os.pipe()
pid = os.fork()
if pid == 0:
    try:
        # Python ignores SIGPIPE and SIGXFSZ, and exec would pass that on.
        for name in ("SIGPIPE", "SIGXFSZ"):
            if hasattr(signal, name):
                signal.signal(getattr(signal, name), signal.SIG_DFL)
        os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
        os.dup2(out_w, 1)
        os.dup2(err_w, 2)
        os.execvp("sh", ["sh", "-c", run, "sh", workdir, command])
    finally:
        os._exit(127)
os.close(out_w)
os.close(err_w)
pipes = {out_r: 1, err_r: 2}
seen = {1: 0, 2: 0}
status = None
stop_at = 0.0
while pipes:
    if status is None:
        done, st = os.waitpid(pid, os.WNOHANG)
        if done:
            status, stop_at = st, time.monotonic() + 1.0
    wait = 0.1 if status is None else min(0.05, stop_at - time.monotonic())
    if wait <= 0:
        break
    ready = select.select(list(pipes), [], [], wait)[0]
    if not ready and status is not None:
        break
    for fd in ready:
        data = os.read(fd, 65536)
        n = pipes[fd]
        if not data:
            del pipes[fd]
            continue
        view = memoryview(data)
        while view:
            view = view[os.write(n, view):]
        if n in files and seen[n] < cap:
            view = memoryview(data)[:cap - seen[n]]
            while view:
                view = view[os.write(files[n], view):]
        seen[n] += len(data)
if status is None:
    status = os.waitpid(pid, 0)[1]
for fd in files.values():
    os.close(fd)
if files and max(seen.values()) <= keep:
    for n in (1, 2):
        os.unlink(spool + "/" + str(n))
    os.rmdir(spool)
sys.exit(128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status))
"""

# Set while one of BaseSandbox's own file operations is running, so execute()
# can tell those bounded scripts from commands the agent asked for.
_FILE_OPERATION: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "platinum_deepagents_file_operation", default=False
)


@dataclass
class _Run:
    """What one command produced, before it is shaped into an ExecuteResponse."""

    stdout: str = ""
    stderr: str = ""
    exit_code: Optional[int] = None
    timed_out: bool = False
    #: Output was lost before it reached us (a capture cap, the guest's ring buffer).
    truncated: bool = False
    #: A line for the agent about how the run ended, appended to the output.
    note: str = ""


class _Capture:
    """stdout and stderr of a streamed process, each kept up to ``limit`` bytes."""

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._streams = {"stdout": bytearray(), "stderr": bytearray()}
        self.overflow = False
        self.dropped = 0
        #: Bytes each stream produced, counting the ones the guest dropped.
        self.seen = {"stdout": 0, "stderr": 0}

    def add(self, event: ProcessEvent) -> None:
        self.dropped += event.dropped
        buf = self._streams[event.type]
        data = event.data if isinstance(event.data, bytes) else event.data.encode("utf-8")
        self.seen[event.type] += event.dropped + len(data)
        room = self._limit - len(buf)
        if len(data) > room:
            self.overflow = True
            data = data[: max(room, 0)]
        buf.extend(data)

    def run(self, exit_code: Optional[int], *, timed_out: bool = False) -> _Run:
        note = (
            f"[{self.dropped} bytes of output were lost before they could be read: the sandbox keeps "
            "the last 256 KiB of each output stream of a running command]"
            if self.dropped
            else ""
        )
        return _Run(
            stdout=self._streams["stdout"].decode("utf-8", errors="replace"),
            stderr=self._streams["stderr"].decode("utf-8", errors="replace"),
            exit_code=exit_code,
            timed_out=timed_out,
            truncated=self.overflow or self.dropped > 0,
            note=note,
        )


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def _combine(stdout: str, stderr: str) -> str:
    if not stderr:
        return stdout
    if not stdout:
        return stderr
    return stdout + ("" if stdout.endswith("\n") else "\n") + stderr


def _truncate(output: str, limit: int) -> tuple[str, bool]:
    encoded = output.encode("utf-8")
    if len(encoded) <= limit:
        return output, False
    kept = encoded[:limit].decode("utf-8", errors="ignore")
    return f"{kept}\n\n... Output truncated at {limit} bytes.", True


def _file_error(error: PlatinumError, *, writing: bool) -> str:
    """A Deep Agents ``FileOperationError`` for a filesystem API refusal, or the
    API's own message when it is none of those."""
    code = error.code or ""
    text = str(error).lower()
    # A GET of a directory answers 404 "is a directory"; a PUT answers 409 not_a_file.
    if code == "not_a_file" or (error.status == 404 and "is a directory" in text):
        return IS_DIRECTORY
    if code == "not_a_directory" or (error.status == 404 and "not a directory" in text):
        return INVALID_PATH if writing else FILE_NOT_FOUND
    if code == "path_not_found" or (error.status == 404 and "no such file" in text):
        return FILE_NOT_FOUND
    if code == "permission_denied":
        return PERMISSION_DENIED
    if error.status == 400:  # `..` segments, NUL bytes
        return INVALID_PATH
    return str(error) or type(error).__name__


def _write_limit(error: PlatinumError) -> Optional[int]:
    """The per-write byte limit a ``413 payload_too_large`` states, if any."""
    limit = error.body.get("max_bytes") if error.status == 413 and isinstance(error.body, dict) else None
    return limit if isinstance(limit, int) and limit > 0 else None


def _open_client(client: Optional[Platinum], token: Optional[str], api_url: Optional[str]) -> tuple[Platinum, bool]:
    if client is not None:
        if token is not None or api_url is not None:
            raise ValueError("pass either client= or token=/api_url=, not both")
        return client, False
    return Platinum(token=token, api_url=api_url), True


class PlatinumSandbox(BaseSandbox):
    """A Deep Agents sandbox backend on one Platinum sandbox.

    Wrap an existing :class:`platinum.Sandbox` with ``PlatinumSandbox(sandbox=sbx)``,
    make a new one with :meth:`create`, or attach to one by id with
    :meth:`connect`.

    Args:
        sandbox: The Platinum sandbox to run in.
        timeout: Seconds a command may run when ``execute`` gets no timeout.
            ``0`` means no timeout.
        workdir: Absolute directory every command starts in, created if it is
            missing. ``None`` keeps the template's own (``/`` on ``pt-base``).
        max_output_bytes: Output ``execute`` returns before it cuts the rest
            and sets ``truncated``.
        file_transfer_timeout: Seconds one filesystem request may take.
        start_timeout: Seconds to wait for a stopped sandbox to start again.
    """

    def __init__(
        self,
        *,
        sandbox: Sandbox,
        timeout: int = DEFAULT_TIMEOUT,
        workdir: Optional[str] = None,
        max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
        file_transfer_timeout: float = 600.0,
        start_timeout: float = 120.0,
    ) -> None:
        if timeout < 0:
            raise ValueError(f"timeout must be non-negative, got {timeout}")
        if max_output_bytes <= 0:
            raise ValueError(f"max_output_bytes must be positive, got {max_output_bytes}")
        if workdir is not None and not workdir.startswith("/"):
            raise ValueError(f"workdir must be an absolute path, got {workdir!r}")
        self._sandbox = sandbox
        self._default_timeout = timeout
        self._workdir = workdir
        self._max_output_bytes = max_output_bytes
        self._file_transfer_timeout = file_transfer_timeout
        self._start_timeout = start_timeout
        # Set by create()/connect(): what close() releases.
        self._owned_client: Optional[Platinum] = None
        self._delete_on_close = False

    # ── lifecycle ─────────────────────────────────────────────────────────

    @classmethod
    def create(
        cls,
        *,
        client: Optional[Platinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        template: Optional[str] = None,
        name: Optional[str] = None,
        cpu: Optional[int] = None,
        ram_mb: Optional[int] = None,
        disk_gb: Optional[int] = None,
        env: Optional[dict[str, str]] = None,
        timeout: int = DEFAULT_TIMEOUT,
        workdir: Optional[str] = None,
        max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
        file_transfer_timeout: float = 600.0,
        start_timeout: float = 120.0,
        **create_options: Any,
    ) -> PlatinumSandbox:
        """Create a sandbox and return a backend on it, once it is running.

        ``client`` shares an existing :class:`platinum.Platinum`; otherwise one
        is opened from ``token``/``api_url`` (default: ``PT_TOKEN``/``PT_API_URL``)
        and closed by :meth:`close`. ``name`` defaults to ``deepagents-<random>``.
        ``create_options`` go to ``Platinum.sandboxes.create`` as they are
        (``region``, ``secrets``, ``network``, ``volumes``,
        ``auto_stop_minutes``, ``metadata``, ...).

        :meth:`close`, or leaving a ``with`` block, deletes the sandbox.
        """
        platinum, owned = _open_client(client, token, api_url)
        try:
            sandbox = cls._create_sandbox(
                platinum,
                template=template,
                name=name or f"deepagents-{uuid.uuid4().hex[:12]}",
                cpu=cpu,
                ram_mb=ram_mb,
                disk_gb=disk_gb,
                env=env,
                wait_timeout_ms=int(start_timeout * 1000),
                **create_options,
            )
            backend = cls(
                sandbox=sandbox,
                timeout=timeout,
                workdir=workdir,
                max_output_bytes=max_output_bytes,
                file_transfer_timeout=file_transfer_timeout,
                start_timeout=start_timeout,
            )
        except BaseException:
            if owned:
                platinum.close()
            raise
        backend._owned_client = platinum if owned else None
        backend._delete_on_close = True
        return backend

    @staticmethod
    def _create_sandbox(platinum: Platinum, *, wait_timeout_ms: int, **options: Any) -> Sandbox:
        try:
            return platinum.sandboxes.create(wait_for_running=True, wait_timeout_ms=wait_timeout_ms, **options)
        except PlatinumError as e:
            # A wait that failed after the create succeeded still made a
            # sandbox, and its record is the error body. Do not leave it running.
            orphan = e.body.get("id") if e.status == 0 and isinstance(e.body, dict) else None
            if isinstance(orphan, str) and orphan.startswith("sbx_"):
                try:
                    platinum.sandboxes.delete(orphan)
                except Exception as cleanup_error:
                    logger.warning("Platinum sandbox %s: cleanup after a failed create failed: %s", orphan, cleanup_error)
            raise

    @classmethod
    def connect(
        cls,
        sandbox_id: str,
        *,
        client: Optional[Platinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        timeout: int = DEFAULT_TIMEOUT,
        workdir: Optional[str] = None,
        max_output_bytes: int = DEFAULT_MAX_OUTPUT_BYTES,
        file_transfer_timeout: float = 600.0,
        start_timeout: float = 120.0,
    ) -> PlatinumSandbox:
        """Attach to an existing sandbox by id (``NotFoundError`` if there is
        none). A stopped sandbox is started by the first operation that needs
        it. :meth:`close` leaves the sandbox alone; :meth:`delete_sandbox`
        deletes it."""
        platinum, owned = _open_client(client, token, api_url)
        try:
            backend = cls(
                sandbox=platinum.sandboxes.connect(sandbox_id),
                timeout=timeout,
                workdir=workdir,
                max_output_bytes=max_output_bytes,
                file_transfer_timeout=file_transfer_timeout,
                start_timeout=start_timeout,
            )
        except BaseException:
            if owned:
                platinum.close()
            raise
        backend._owned_client = platinum if owned else None
        return backend

    @property
    def id(self) -> str:
        """The Platinum sandbox id."""
        return self._sandbox.id

    @property
    def sandbox(self) -> Sandbox:
        """The Platinum handle, for what Deep Agents has no verb for
        (snapshots, exposed ports, managed processes, metrics)."""
        return self._sandbox

    def delete_sandbox(self) -> None:
        """Delete the Platinum sandbox. A sandbox that is already gone is not an error."""
        try:
            self._sandbox.delete()
        except NotFoundError:
            pass
        self._delete_on_close = False

    def close(self) -> None:
        """Delete the sandbox if :meth:`create` made it, and close the HTTP
        client if this object opened it."""
        try:
            if self._delete_on_close:
                self.delete_sandbox()
        finally:
            if self._owned_client is not None:
                self._owned_client.close()
                self._owned_client = None

    def __enter__(self) -> PlatinumSandbox:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def _call(self, operation: Callable[[], T]) -> T:
        """Run ``operation``; when the sandbox is not running, start it and run
        it once more. A ``sandbox_not_running`` refusal means nothing ran."""
        try:
            return operation()
        except PlatinumError as e:
            if e.code != "sandbox_not_running":
                raise
        logger.info("Platinum sandbox %s is not running; starting it", self._sandbox.id)
        self._sandbox.start(wait_for_running=True, wait_timeout_ms=int(self._start_timeout * 1000))
        return operation()

    # ── execute ───────────────────────────────────────────────────────────

    def execute(self, command: str, *, timeout: Optional[int] = None) -> ExecuteResponse:
        """Run a shell command in the sandbox.

        Args:
            command: Shell command string, run with ``bash -c``.
            timeout: Seconds the command may run. ``None`` uses the backend's
                default; ``0`` means no timeout.

        Returns:
            ``ExecuteResponse`` with stdout followed by stderr, the exit code
            (124 on a timeout) and whether the output was cut.
        """
        file_operation = _FILE_OPERATION.get()
        if timeout is not None:
            budget = timeout
        else:
            budget = _FILE_OP_TIMEOUT_S if file_operation else self._default_timeout
        if budget < 0:
            raise ValueError(f"timeout must be non-negative, got {budget}")
        workdir = self._workdir or ""
        limit = None if file_operation else self._max_output_bytes
        try:
            if 0 < budget <= _EXEC_MAX_S:
                argv = ["sh", "-c", _RUN_SCRIPT, "sh", workdir, command]
                run = self._call(lambda: self._exec(argv, budget))
            else:
                run = self._call(lambda: self._run_process(workdir, command, budget, limit))
        except PlatinumError as e:
            logger.debug("Platinum sandbox %s: execute failed: %s", self._sandbox.id, e)
            return ExecuteResponse(output=f"Error executing command ({type(e).__name__}): {e}", exit_code=1)
        return self._response(run, budget, defaulted=timeout is None, limit=limit)

    def _exec(self, argv: list[str], timeout_s: int) -> _Run:
        """One ``POST /exec``: the guest kills the command at ``timeout_s``."""
        sid = _resource_id_segment(self._sandbox.id, "sandbox id")
        try:
            response = self._sandbox._c.request(
                "POST",
                f"/v1/sandboxes/{sid}/exec",
                json={"cmd": argv, "timeout_ms": timeout_s * 1000},
                timeout=timeout_s + _EXEC_HTTP_GRACE_S,
            )
        except PlatinumTimeoutError:
            return _Run(timed_out=True, note="[no answer from the sandbox before the deadline]")
        except PlatinumError as e:
            if e.status == 413 and e.code == "output_too_large":
                # The command ran; running it again would run it twice.
                return _Run(
                    note=(
                        "Error: the command ran, but its output was over Platinum's 16 MiB limit for one "
                        "command and was discarded. Run it again with the output redirected to a file "
                        "(cmd > /tmp/out.log 2>&1) and read that file."
                    ),
                    truncated=True,
                )
            raise
        result = response.get("result") if isinstance(response, dict) else None
        if not isinstance(result, dict):
            raise PlatinumError(0, response, "malformed exec response", "malformed_exec_response")
        stdout, stderr = _text(result.get("stdout")), _text(result.get("stderr"))
        if result.get("timed_out") is True:
            return _Run(stdout=stdout, stderr=stderr, timed_out=True)
        exit_code = result.get("exit_code")
        if not isinstance(exit_code, int):
            exit_code = 0 if result.get("ok") is not False else 1
        error = result.get("error")
        if result.get("ok") is False and isinstance(error, str) and error and not stderr:
            stderr = error  # the guest could not start the command at all (exit 127)
        return _Run(stdout=stdout, stderr=stderr, exit_code=exit_code)

    def _run_process(self, workdir: str, command: str, timeout_s: int, limit: Optional[int]) -> _Run:
        """A managed process, its output streamed until it exits. ``timeout_s``
        is armed in the guest (0: none), with a client deadline behind it."""
        # One byte past the limit, so _response sees the overflow and cuts with its marker.
        cap = limit + 1 if limit is not None else _MAX_CAPTURE_BYTES
        spool = f"{_SPOOL_ROOT}/.deepagents-run-{uuid.uuid4().hex}"
        argv = ["sh", "-c", _MANAGED_SCRIPT, "sh", _RELAY_SCRIPT, _RUN_SCRIPT,
                spool, str(cap), str(_SPOOL_KEEP_BYTES), workdir, command]
        process = self._sandbox.process.start(argv, timeout_ms=timeout_s * 1000 if timeout_s else None)
        capture = _Capture(cap)
        deadline = time.monotonic() + timeout_s + _PROCESS_GRACE_S if timeout_s else None
        # The server closes a stream connection after max_seconds, which hands
        # control back here (a `reconnect` event) to check the client deadline.
        max_seconds = min(_STREAM_MAX_SECONDS, int(timeout_s + _PROCESS_GRACE_S)) if timeout_s else _STREAM_MAX_SECONDS
        stream = cast("Generator[ProcessEvent, None, None]", process.stream(encoding="base64", max_seconds=max_seconds))
        run: Optional[_Run] = None
        try:
            for event in stream:
                if event.type in ("stdout", "stderr"):
                    capture.add(event)
                elif event.type == "exit":
                    run = capture.run(None, timed_out=True) if event.timed_out else capture.run(event.exit_code)
                    break
                elif deadline is not None and time.monotonic() >= deadline:
                    self._kill_quietly(process.kill)
                    run = capture.run(None, timed_out=True)
                    break
        except BaseException:
            # The caller gave up or the stream failed: do not leave the command running.
            self._kill_quietly(process.kill)
            raise
        finally:
            stream.close()
        if run is None:
            self._kill_quietly(process.kill)
            self._remove_spool(spool)
            raise PlatinumError(0, None, f"process {process.handle}: output stream ended without an exit", "stream_ended")
        return self._settle_spool(run, capture, spool, cap)

    def _settle_spool(self, run: _Run, capture: _Capture, spool: str, cap: int) -> _Run:
        """Read back from the relay's spool what the stream missed, and remove
        the spool. Never raises: the command already ran, and an error here
        must not make ``_call`` run it again."""
        # The relay removes its own spool when both streams stayed short, unless
        # it was killed first (a timeout).
        if not run.timed_out and max(capture.seen.values()) <= _SPOOL_KEEP_BYTES:
            return run
        try:
            if capture.dropped:
                spooled = self._read_spool(spool, cap)
                if spooled is not None:
                    stdout, stderr = spooled
                    run = replace(
                        run,
                        stdout=stdout.decode("utf-8", errors="replace"),
                        stderr=stderr.decode("utf-8", errors="replace"),
                        truncated=max(capture.seen.values()) > cap,
                        note="",
                    )
        finally:
            self._remove_spool(spool)
        return run

    def _read_spool(self, spool: str, cap: int) -> Optional[tuple[bytes, bytes]]:
        """The relay's spooled (stdout, stderr), or None when there is none
        (a template without python3) or it cannot be read."""
        sid = _resource_id_segment(self._sandbox.id, "sandbox id")
        streams: list[bytes] = []
        for n in (1, 2):
            try:
                response = self._sandbox._c.request(
                    "GET",
                    f"/v1/sandboxes/{sid}/files",
                    query={"path": f"{spool}/{n}", "offset": 0, "limit": cap},
                    raw_response=True,
                    timeout=self._file_transfer_timeout,
                )
            except PlatinumError as e:
                logger.debug("Platinum sandbox %s: reading the output spool %s failed: %s", self._sandbox.id, spool, e)
                return None
            streams.append(bytes(response.content))
        return streams[0], streams[1]

    def _remove_spool(self, spool: str) -> None:
        try:
            self._exec(["rm", "-rf", "--", spool], 30)
        except PlatinumError as e:
            logger.debug("Platinum sandbox %s: removing %s failed: %s", self._sandbox.id, spool, e)

    @staticmethod
    def _kill_quietly(kill: Callable[[], None]) -> None:
        try:
            kill()
        except Exception as e:
            logger.debug("Platinum: killing a process failed: %s", e)

    def _response(self, run: _Run, timeout: int, *, defaulted: bool, limit: Optional[int]) -> ExecuteResponse:
        output = _combine(run.stdout, run.stderr)
        if run.note:  # first, so cutting the output cannot drop it
            output = f"{run.note}\n{output}" if output else run.note
        exit_code = run.exit_code
        if run.timed_out:
            head = f"Command timed out after {timeout} seconds."
            if defaulted:
                head += " For a long-running command, pass a larger timeout."
            output = f"{head}\n\nOutput before the timeout:\n{output}" if output else head
            exit_code = TIMEOUT_EXIT_CODE
        truncated = run.truncated
        if limit is not None:
            output, cut = _truncate(output, limit)
            truncated = truncated or cut
        return ExecuteResponse(output=output, exit_code=exit_code, truncated=truncated)

    # ── files ─────────────────────────────────────────────────────────────

    def upload_files(self, files: list[tuple[str, bytes]]) -> list[FileUploadResponse]:
        """Write each ``(path, content)``, creating parent directories. A failure
        is reported on that file's response; the others still go through."""
        responses: list[FileUploadResponse] = []
        for path, content in files:
            if not path.startswith("/"):
                responses.append(FileUploadResponse(path=path, error=INVALID_PATH))
                continue
            try:
                self._call(functools.partial(self._write, path, bytes(content)))
            except PlatinumError as e:
                responses.append(FileUploadResponse(path=path, error=_file_error(e, writing=True)))
                continue
            responses.append(FileUploadResponse(path=path, error=None))
        return responses

    def download_files(self, paths: list[str]) -> list[FileDownloadResponse]:
        """Read each path. A failure is reported on that path's response; the
        others still go through."""
        responses: list[FileDownloadResponse] = []
        for path in paths:
            if not path.startswith("/"):
                responses.append(FileDownloadResponse(path=path, content=None, error=INVALID_PATH))
                continue
            try:
                content = self._call(functools.partial(self._read, path))
            except PlatinumError as e:
                responses.append(FileDownloadResponse(path=path, content=None, error=_file_error(e, writing=False)))
                continue
            responses.append(FileDownloadResponse(path=path, content=content, error=None))
        return responses

    def _write(self, path: str, data: bytes) -> None:
        # One request per part, never files.write(): that splits a large body itself, and this
        # method already sizes its parts (to the limit a 413 states) and joins them under /tmp.
        part_size = _MAX_UPLOAD_PART_BYTES
        if len(data) <= part_size:
            try:
                self._sandbox.files._put_once(path, data, self._file_transfer_timeout, False)
                return
            except PlatinumError as e:
                limit = _write_limit(e)
                if limit is None or limit >= len(data):
                    raise
                part_size = limit
        # Past one request's limit: upload parts, join them in the guest.
        parts_dir = f"{_UPLOAD_PARTS_ROOT}/.deepagents-upload-{uuid.uuid4().hex}"
        try:
            offset = index = 0
            while offset < len(data):
                chunk = data[offset : offset + part_size]
                try:
                    self._sandbox.files._put_once(
                        f"{parts_dir}/part-{index:06d}", chunk, self._file_transfer_timeout, False
                    )
                except PlatinumError as e:
                    # A deployment with a lower per-write cap says so: retry this part smaller.
                    limit = _write_limit(e)
                    if limit is None or limit >= len(chunk):
                        raise
                    part_size = limit
                    continue
                offset += len(chunk)
                index += 1
            run = self._exec(["sh", "-c", _JOIN_PARTS_SCRIPT, "sh", path, parts_dir], _EXEC_MAX_S)
            if run.timed_out or run.exit_code != 0:
                detail = (run.stderr or run.stdout or run.note).strip()[:500]
                raise PlatinumError(0, None, f"joining the uploaded parts of {path} failed: {detail}", "upload_join_failed")
        finally:
            try:
                self._exec(["rm", "-rf", "--", parts_dir], 30)
            except PlatinumError as e:
                logger.debug("Platinum sandbox %s: removing %s failed: %s", self._sandbox.id, parts_dir, e)

    def _read(self, path: str) -> bytes:
        try:
            return bytes(self._sandbox.files.read(path, timeout=self._file_transfer_timeout))
        except PlatinumError as e:
            if e.status != 413:
                raise
        # Past one read's limit: ranged reads until EOF.
        sid = _resource_id_segment(self._sandbox.id, "sandbox id")
        out = bytearray()
        while True:
            response = self._sandbox._c.request(
                "GET",
                f"/v1/sandboxes/{sid}/files",
                query={"path": path, "offset": len(out), "limit": _MAX_RANGE_READ_BYTES},
                raw_response=True,
                timeout=self._file_transfer_timeout,
            )
            chunk = response.content
            out.extend(chunk)
            if response.headers.get("x-pt-eof") == "true" or len(chunk) < _MAX_RANGE_READ_BYTES:
                return bytes(out)


def _as_file_operation(method: Callable[..., Any]) -> Callable[..., Any]:
    """Wrap a BaseSandbox file operation so the commands it runs through
    ``execute`` are known to be its own (see ``_FILE_OPERATION``). The wrapper
    passes every argument through, so it keeps working when Deep Agents adds a
    parameter, and ``functools.wraps`` keeps the signature it reports."""
    if inspect.iscoroutinefunction(method):

        @functools.wraps(method)
        async def async_wrapper(self: PlatinumSandbox, *args: Any, **kwargs: Any) -> Any:
            token = _FILE_OPERATION.set(True)
            try:
                return await method(self, *args, **kwargs)
            finally:
                _FILE_OPERATION.reset(token)

        return async_wrapper

    @functools.wraps(method)
    def wrapper(self: PlatinumSandbox, *args: Any, **kwargs: Any) -> Any:
        token = _FILE_OPERATION.set(True)
        try:
            return method(self, *args, **kwargs)
        finally:
            _FILE_OPERATION.reset(token)

    return wrapper


# The BaseSandbox methods that run their own scripts through execute(). Their
# async forms reach execute() through asyncio.to_thread, which carries the
# context variable along.
for _name in ("ls", "als", "read", "aread", "write", "awrite", "edit", "aedit",
              "delete", "grep", "agrep", "glob", "aglob"):
    _base_method = getattr(BaseSandbox, _name, None)
    if callable(_base_method):
        setattr(PlatinumSandbox, _name, _as_file_operation(_base_method))
del _name, _base_method


# ── the Deep Agents CLI provider ─────────────────────────────────────────────


def _cli_provider_base() -> type:
    """The CLI's ``SandboxProvider`` base class when ``deepagents_code`` is
    installed (it always is inside ``dcode``), so the provider inherits what the
    CLI adds to it; ``object`` otherwise, so this module imports without it."""
    try:
        from deepagents_code.integrations.sandbox_provider import (  # type: ignore[import-not-found, unused-ignore]
            SandboxProvider,
        )
    except ImportError:
        return object
    return cast(type, SandboxProvider)


if TYPE_CHECKING:
    _CliProviderBase = object
else:
    _CliProviderBase = _cli_provider_base()

#: The working directory of a sandbox the Deep Agents CLI uses. The CLI tells
#: the agent its tools run here, and every command starts in it.
CLI_WORKDIR = "/workspace"

# What a CLI user may set under [sandboxes.providers.platinum.params].
_CLI_CREATE_OPTIONS = frozenset(
    {"template", "name", "cpu", "ram_mb", "disk_gb", "region", "env", "secrets", "volumes",
     "allow_internet_access", "network", "auto_stop_minutes", "ttl_seconds", "metadata"}
)
_CLI_BACKEND_OPTIONS = frozenset({"timeout", "max_output_bytes", "file_transfer_timeout", "start_timeout"})


def _cli_env(name: str) -> Optional[str]:
    """A variable as the CLI resolves it: ``DEEPAGENTS_CODE_<name>`` first, in
    the workspace's environment. Plain ``os.environ`` outside the CLI."""
    try:
        from deepagents_code.model_config import resolve_env_var  # type: ignore[import-not-found, unused-ignore]
    except ImportError:
        return os.environ.get(name) or None
    return cast(Optional[str], resolve_env_var(name))


def _cli_working_dir() -> str:
    """Where the CLI tells the agent its tools run: a config file's ``working_dir``
    for ``platinum``, else :data:`CLI_WORKDIR`."""
    try:
        from deepagents_code.integrations.sandbox_registry import (  # type: ignore[import-not-found, unused-ignore]
            SandboxRegistry,
        )
    except ImportError:
        return CLI_WORKDIR
    try:
        working_dir = getattr(SandboxRegistry.load().get_metadata("platinum"), "working_dir", None)
    except Exception as e:  # a broken config is the CLI's to report
        logger.debug("deepagents CLI registry: %s", e)
        return CLI_WORKDIR
    return working_dir if isinstance(working_dir, str) and working_dir.startswith("/") else CLI_WORKDIR


class PlatinumSandboxProvider(_CliProviderBase):
    """The ``platinum`` sandbox provider of the Deep Agents CLI.

    ``pip install platinum-sdk`` next to ``deepagents-code`` (``dcode install
    platinum-sdk --package``) registers it through the
    ``deepagents_code.sandbox_providers`` entry point; ``dcode --sandbox
    platinum`` then creates a sandbox, runs the agent's tools in
    :data:`CLI_WORKDIR`, and deletes it on exit. ``--sandbox-id`` attaches to an
    existing sandbox, which the CLI leaves running.

    The key and the API come from ``PT_TOKEN`` and ``PT_API_URL`` (or their
    ``DEEPAGENTS_CODE_`` variants). ``get_or_create`` takes the create options
    of :meth:`PlatinumSandbox.create` (``template``, ``cpu``, ``ram_mb``,
    ``region``, ...). To set them in ``~/.deepagents/config.toml``, declare the
    provider there, which then takes the place of the entry point::

        [sandboxes.providers.platinum]
        class_path = "platinum.deepagents:PlatinumSandboxProvider"
        working_dir = "/workspace"          # optional; commands run where the CLI says they do
        [sandboxes.providers.platinum.params]
        template = "my-template"
        cpu = 2
    """

    def __init__(self) -> None:
        # The CLI builds a provider just to read its metadata, so nothing here
        # may need a key or the network: the client opens on first use.
        self._client: Optional[Platinum] = None

    @property
    def metadata(self) -> Any:
        """The CLI's ``SandboxProviderMetadata`` for ``platinum``, or None
        outside the CLI."""
        try:
            from deepagents_code.integrations.sandbox_provider import (  # type: ignore[import-not-found, unused-ignore]
                SandboxInstallHint,
                SandboxProviderMetadata,
            )
        except ImportError:
            return None
        return SandboxProviderMetadata(
            name="platinum",
            working_dir=CLI_WORKDIR,
            install=SandboxInstallHint(kind="package", name="platinum-sdk"),
            supports_sandbox_id=True,
            supports_snapshot_name=False,
            backend_module="platinum.deepagents",
        )

    def _platinum(self) -> Platinum:
        if self._client is None:
            self._client = Platinum(token=_cli_env("PT_TOKEN"), api_url=_cli_env("PT_API_URL"))
        return self._client

    def get_or_create(self, *, sandbox_id: Optional[str] = None, **kwargs: Any) -> PlatinumSandbox:
        """Attach to ``sandbox_id``, or create a sandbox and wait until it runs.

        Raises:
            ValueError: An option this provider does not know, or create
                options together with ``sandbox_id``.
        """
        unknown = sorted(set(kwargs) - _CLI_CREATE_OPTIONS - _CLI_BACKEND_OPTIONS)
        if unknown:
            raise ValueError(f"Received unsupported arguments: {unknown}")
        backend_options = {k: v for k, v in kwargs.items() if k in _CLI_BACKEND_OPTIONS}
        create_options = {k: v for k, v in kwargs.items() if k in _CLI_CREATE_OPTIONS}
        workdir = _cli_working_dir()
        if sandbox_id:
            if create_options:
                raise ValueError(f"{sorted(create_options)} cannot be combined with sandbox_id")
            return PlatinumSandbox.connect(sandbox_id, client=self._platinum(), workdir=workdir, **backend_options)
        return PlatinumSandbox.create(client=self._platinum(), workdir=workdir, **backend_options, **create_options)

    def delete(self, *, sandbox_id: str, **kwargs: Any) -> None:
        """Delete the sandbox. One that is already gone is not an error."""
        try:
            self._platinum().sandboxes.delete(sandbox_id)
        except NotFoundError:
            pass

    async def aget_or_create(self, *, sandbox_id: Optional[str] = None, **kwargs: Any) -> PlatinumSandbox:
        return await asyncio.to_thread(functools.partial(self.get_or_create, sandbox_id=sandbox_id, **kwargs))

    async def adelete(self, *, sandbox_id: str, **kwargs: Any) -> None:
        await asyncio.to_thread(functools.partial(self.delete, sandbox_id=sandbox_id, **kwargs))
