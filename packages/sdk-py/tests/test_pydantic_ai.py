"""Offline tests for platinum.pydantic_ai, the Pydantic AI workspace backend and capability.

Every request goes to FakePlatinum through httpx.MockTransport. Its "guest" is this machine: exec and managed
processes run the command the backend sends as a local subprocess in its own process group (so the backend's real
`sh` launcher, stop script and core's realpath script run), and the filesystem API reads and writes real files,
answering with the error codes and wording Platinum's API uses. Tests only touch paths under pytest's tmp_path.
Skipped when pydantic-ai is not installed.
"""

from __future__ import annotations

import asyncio
import base64
import errno
import json
import os
import shutil
import signal
import stat as statmod
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

pytest.importorskip("pydantic_ai.workspaces")

from pydantic_ai import Agent, RunContext  # noqa: E402
from pydantic_ai.exceptions import UserError  # noqa: E402
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart  # noqa: E402
from pydantic_ai.models.function import AgentInfo, FunctionModel  # noqa: E402
from pydantic_ai.workspaces import (  # noqa: E402
    AuthorityWorkspace,
    SupportsCommands,
    SupportsFilesystem,
    SupportsRealpath,
    Workspace,
    WorkspaceBackend,
    WorkspaceError,
    WorkspaceOutputLimitError,
    WorkspaceRef,
    WorkspaceTimeoutError,
    WorkspaceUnavailableError,
)

import platinum.pydantic_ai as ppa  # noqa: E402
from platinum import PlatinumTimeoutError  # noqa: E402
from platinum.aio import AsyncPlatinum, AsyncSandbox  # noqa: E402
from platinum.pydantic_ai import PlatinumSandbox, PlatinumSandboxBackend  # noqa: E402

API = "http://pt.test"


def run(coro: Any) -> Any:
    return asyncio.run(coro)


def _go_error(op: str, path: str, error: OSError) -> str:
    """The guest's Go error text for a failed syscall, as the API passes it on."""
    return f"{op} {path}: {os.strerror(error.errno or 0).lower()}"


class FakePlatinum:
    """A small in-memory control plane whose guest is the local machine."""

    def __init__(self) -> None:
        self.sandboxes: dict[str, dict[str, Any]] = {}
        self.procs: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, dict[str, list[str]], Any]] = []
        #: (argv, timeout_ms) -> a guest result to answer instead of running argv (or an `http_status` refusal).
        self.exec_hook: Optional[Callable[[list[str], int], Optional[dict[str, Any]]]] = None
        #: (method, path) -> a response to answer instead of touching the file.
        self.files_hook: Optional[Callable[[str, str], Optional[httpx.Response]]] = None
        #: request body -> a create response to answer instead of making a sandbox.
        self.create_hook: Optional[Callable[[dict[str, Any]], Optional[httpx.Response]]] = None
        self.max_read_bytes = 256 * 1024 * 1024
        self.max_write_bytes = 16 * 1024 * 1024 - 4096
        self.max_list_entries = 100_000
        self.put_sizes: list[int] = []
        self.clients: list[AsyncPlatinum] = []
        self._n = 0

    def _next(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}{self._n:04d}"

    def client(self, **_: Any) -> AsyncPlatinum:
        client = AsyncPlatinum(token="tok", api_url=API, transport=httpx.MockTransport(self.handler), retries=0)
        self.clients.append(client)
        return client

    def add(self, state: str = "running", name: Optional[str] = None) -> str:
        sid = self._next("sbx_")
        self.sandboxes[sid] = {"state": state, "name": name, "env": {}, "body": None, "query": None}
        return sid

    def calls(self, method: str, suffix: str = "") -> list[tuple[str, str, dict[str, list[str]], Any]]:
        return [r for r in self.requests if r[0] == method and r[1].endswith(suffix)]

    def commands(self) -> list[list[str]]:
        """The argv of every exec and process start, with the launcher taken off."""
        out = []
        for method, path, _q, body in self.requests:
            if method == "POST" and (path.endswith("/exec") or path.endswith("/processes")):
                cmd = body["cmd"]
                out.append(cmd[6:] if cmd[:3] == ["sh", "-c", ppa._LAUNCH] else cmd)
        return out

    @staticmethod
    def _err(status: int, code: str, message: str = "", **extra: Any) -> httpx.Response:
        return httpx.Response(status, json={"code": code, "error": message or code, **extra})

    # ── guest ──
    @staticmethod
    async def run_local(argv: list[str], timeout_ms: Optional[int], env: Optional[dict[str, str]] = None,
                        cwd: Optional[str] = None) -> dict[str, Any]:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
            env={**os.environ, **(env or {})}, cwd=cwd)
        out, err = bytearray(), bytearray()

        async def drain(stream: Any, buf: bytearray) -> None:  # kept as it arrives, so a timeout keeps it
            while chunk := await stream.read(65536):
                buf.extend(chunk)

        readers = asyncio.gather(drain(proc.stdout, out), drain(proc.stderr, err))
        try:
            await asyncio.wait_for(proc.wait(), timeout_ms / 1000 if timeout_ms else None)
        except asyncio.TimeoutError:
            os.killpg(proc.pid, signal.SIGKILL)  # the whole group, as the guest does
            await proc.wait()
            await asyncio.wait_for(readers, 5)
            return {"ok": False, "stdout": out.decode(errors="replace"), "stderr": err.decode(errors="replace"),
                    "exit_code": -1, "error": "timeout", "timed_out": True}
        except asyncio.CancelledError:
            os.killpg(proc.pid, signal.SIGKILL)
            raise
        try:  # a detached child may hold the pipes: the guest stops waiting for them soon after the exit
            await asyncio.wait_for(asyncio.shield(readers), 2)
        except asyncio.TimeoutError:
            pass
        code = proc.returncode if proc.returncode is not None and proc.returncode >= 0 else -1
        return {"ok": True, "exit_code": code, "stdout": out.decode(errors="replace"), "stderr": err.decode(errors="replace")}

    async def handler(self, request: httpx.Request) -> httpx.Response:
        url = urlsplit(str(request.url))
        query = parse_qs(url.query)
        body: Any = None
        if request.content and request.headers.get("content-type", "").startswith("application/json"):
            body = json.loads(request.content)
        self.requests.append((request.method, url.path, query, body))
        parts = url.path.strip("/").split("/")
        assert parts[:2] == ["v1", "sandboxes"], url.path
        rest = parts[2:]
        if not rest:
            if request.method == "GET":
                rows = [{"id": k, "name": v["name"], "state": v["state"]} for k, v in self.sandboxes.items()]
                return httpx.Response(200, json={"rows": rows, "total": len(rows), "has_more": False})
            hooked = self.create_hook(body) if self.create_hook else None
            if hooked is not None:
                return hooked
            sid = self.add("running", body.get("name"))
            self.sandboxes[sid].update(env=dict(body.get("env") or {}), body=body, query=query)
            return httpx.Response(201, json={"id": sid, "state": "running", "name": body.get("name")})
        sid = rest[0]
        sbx = self.sandboxes.get(sid)
        if sbx is None or sbx["state"] == "deleted":
            return self._err(404, "sandbox_not_found", "sandbox not found")
        op = rest[1] if len(rest) > 1 else ""
        if not op:
            if request.method == "DELETE":
                sbx["state"] = "deleted"
                return httpx.Response(200, json={"ok": True})
            return httpx.Response(200, json={"id": sid, "state": sbx["state"], "name": sbx["name"]})
        if op == "start":
            sbx["state"] = "running"
            return httpx.Response(200, json={"id": sid, "state": "running"})
        if op == "env":
            sbx["env"].update(body["env"])
            return httpx.Response(200, json={"keys": sorted(body["env"])})
        if sbx["state"] != "running":
            return self._err(409, "sandbox_not_running", f"sandbox is {sbx['state']}")
        if op == "exec":
            hooked = self.exec_hook(body["cmd"], body["timeout_ms"]) if self.exec_hook else None
            if hooked is not None and "raise" in hooked:  # a transport failure
                raise hooked["raise"]
            if hooked is not None and "http_status" in hooked:
                return self._err(hooked["http_status"], hooked["code"], **hooked.get("extra", {}))
            result = hooked if hooked is not None else await self.run_local(body["cmd"], body["timeout_ms"], sbx["env"])
            return httpx.Response(200, json={"result": result, "error": None if result.get("ok") else result.get("error")})
        if op == "processes":
            return await self.processes(request, sbx, rest[2:], body)
        if op == "files":
            return await self.files(request, rest[2:], query)
        raise AssertionError(f"unhandled route {request.method} {url.path}")

    # ── managed processes ──
    async def processes(self, request: httpx.Request, sbx: dict[str, Any], rest: list[str], body: Any) -> httpx.Response:
        if not rest:
            handle = self._next("p_")
            hooked = self.exec_hook(body["cmd"], body.get("timeout_ms") or 0) if self.exec_hook else None
            if hooked is None:
                task = asyncio.ensure_future(self.run_local(body["cmd"], body.get("timeout_ms"), {**sbx["env"], **(body.get("env") or {})}))
            else:
                task = asyncio.ensure_future(asyncio.sleep(0, result=hooked))
            self.procs[handle] = {"body": body, "task": task, "killed": False}
            return httpx.Response(200, json={"handle": handle, "pid": 100, "pty": False})
        proc = self.procs[rest[0]]
        if request.method == "DELETE":
            proc["killed"] = True
            proc["task"].cancel()
            return httpx.Response(200, json={"ok": True})
        if rest[1:] == []:
            return httpx.Response(200, json={"handle": rest[0], "pid": 100, "running": False, "exit_code": 143,
                                             "exit_signal": 15})
        assert rest[1:] == ["stream"], rest
        result = await proc["task"]
        if result.get("stream") is not None:  # a hook's raw SSE body
            return httpx.Response(200, text=result["stream"], headers={"content-type": "text/event-stream"})
        frames, offsets = [], {"stdout": 0, "stderr": 0}
        for name in ("stdout", "stderr"):
            data = (result.get(name) or "").encode()
            if data:
                offsets[name] = len(data)
                payload = {"data": base64.b64encode(data).decode(), "encoding": "base64", "offset": len(data)}
                frames.append(f"event: {name}\ndata: {json.dumps(payload)}\n\n")
        exit_payload = {"exit_code": 137 if result.get("timed_out") else result.get("exit_code"),
                        "timed_out": bool(result.get("timed_out")),
                        "stdout_offset": offsets["stdout"], "stderr_offset": offsets["stderr"]}
        frames.append(f"event: exit\ndata: {json.dumps(exit_payload)}\n\n")
        return httpx.Response(200, text="".join(frames), headers={"content-type": "text/event-stream"})

    # ── filesystem API, on real files ──
    async def files(self, request: httpx.Request, rest: list[str], query: dict[str, list[str]]) -> httpx.Response:
        path = query["path"][0]
        hooked = self.files_hook(request.method, path) if self.files_hook else None
        if hooked is not None:
            return hooked
        if ".." in path.split("/") or "\0" in path:
            return self._err(400, "bad_request", "path contains .. segment")
        sub = rest[0] if rest else ""
        method = request.method
        if sub == "stat":
            try:
                st = os.stat(path)
            except OSError as e:
                return self._err(404, "not_found", _go_error("stat", path, e))
            return httpx.Response(200, json={"ok": True, "size": st.st_size, "mode": statmod.S_IMODE(st.st_mode),
                                             "is_dir": statmod.S_ISDIR(st.st_mode), "mtime": 0})
        if sub == "list":
            try:
                with os.scandir(path) as it:
                    found = list(it)
            except OSError as e:
                return self._err(404, "not_found", _go_error("open", path, e))
            if len(found) > self.max_list_entries:
                return self._err(413, "list_too_large", "listing too large")
            entries = []
            for e in found:
                st = e.stat(follow_symlinks=False)
                entries.append({"name": e.name, "size": st.st_size, "mode": statmod.S_IMODE(st.st_mode),
                                "is_dir": statmod.S_ISDIR(st.st_mode)})
            return httpx.Response(200, json={"ok": True, "entries": entries})
        if sub == "mkdir":
            try:
                os.makedirs(path, exist_ok=True)
            except (FileExistsError, NotADirectoryError):
                return self._err(409, "not_a_directory", f"cannot mkdir {path}: a component of the path is a regular file, not a directory")
            return httpx.Response(200, json={"ok": True})
        if method == "DELETE":
            if not os.path.lexists(path):
                return self._err(404, "path_not_found", f"no such file or directory: {path}")
            if os.path.isdir(path) and not os.path.islink(path):
                if query.get("recurse") == ["true"]:
                    shutil.rmtree(path)
                elif os.listdir(path):
                    return self._err(409, "directory_not_empty", f"directory {path} is not empty")
                else:
                    os.rmdir(path)
            else:
                os.remove(path)
            return httpx.Response(200, json={"ok": True})
        target = Path(path)
        if method == "PUT":
            self.put_sizes.append(len(request.content))
            if len(request.content) > self.max_write_bytes:
                return self._err(413, "payload_too_large", "file too large for a single write", max_bytes=self.max_write_bytes)
            if target.is_dir():
                return self._err(409, "not_a_file", f"cannot write {path}: it is a directory")
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
            except (FileExistsError, NotADirectoryError):
                return self._err(409, "not_a_directory", f"cannot write {path}: a component of the path is a regular file, not a directory")
            with open(path, "wb") as f:  # through a symlink, as the guest's open does
                f.write(request.content)
            return httpx.Response(200, json={"ok": True, "size": len(request.content), "mode": "644"})
        assert method == "GET"
        if target.is_dir():
            return self._err(404, "not_found", "is a directory")
        if target.is_fifo():
            await asyncio.sleep(3600)  # the guest's open waits for a writer
        try:
            data = target.read_bytes()
        except OSError as e:
            code = "path_not_found" if e.errno == errno.ENOENT else "not_found"
            return self._err(404, code, _go_error("open", path, e))
        if "offset" in query:
            offset, limit = int(query["offset"][0]), int(query["limit"][0])
            chunk = data[offset : offset + limit]
            eof = offset + len(chunk) >= len(data)
            return httpx.Response(200, content=chunk, headers={"x-pt-eof": "true" if eof else "false"})
        if len(data) > self.max_read_bytes:
            return self._err(413, "file_too_large", "file too large", size=len(data), max_bytes=self.max_read_bytes)
        return httpx.Response(200, content=data)


@pytest.fixture(autouse=True)
def scratch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Upload parts, stop claims and listings go under tmp_path, not the machine's /tmp."""
    root = tmp_path / "scratch"
    root.mkdir()
    monkeypatch.setattr(ppa, "_SCRATCH_ROOT", str(root))
    return root


@pytest.fixture
def fake() -> FakePlatinum:
    return FakePlatinum()


@pytest.fixture
def work(tmp_path: Path) -> Path:
    return (tmp_path / "work").resolve()


def backend_on(fake: FakePlatinum, work: Path, **kwargs: Any) -> PlatinumSandboxBackend:
    """A backend attached to a running sandbox, working in `work`."""
    kwargs.setdefault("working_dir", str(work))
    return PlatinumSandboxBackend(client=fake.client(), ref=WorkspaceRef(provider="platinum", id=fake.add()), **kwargs)


# ── module and construction ──────────────────────────────────────────────────


def test_importing_platinum_does_not_import_pydantic_ai() -> None:
    code = "import sys, platinum; sys.exit(1 if any(m == 'pydantic_ai' or m.startswith('pydantic_ai.') for m in sys.modules) else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0


def test_the_backend_implements_the_protocols_and_builds_without_io(fake: FakePlatinum) -> None:
    backend = PlatinumSandboxBackend(client=fake.client())
    for protocol in (WorkspaceBackend, SupportsCommands, SupportsFilesystem, SupportsRealpath):
        assert isinstance(backend, protocol)
    assert backend.ref is None and fake.requests == []


def test_arguments_are_checked_when_built(fake: FakePlatinum) -> None:
    ref = WorkspaceRef(provider="platinum", id="sbx_1")
    with pytest.raises(ValueError, match="either `sandbox` or `ref`"):
        PlatinumSandboxBackend(sandbox=AsyncSandbox(fake.client(), "sbx_1"), ref=ref)
    with pytest.raises(ValueError, match="unsupported workspace provider"):
        PlatinumSandboxBackend(ref=WorkspaceRef(provider="e2b", id="x"))
    with pytest.raises(ValueError, match="invalid Platinum workspace ref id"):
        PlatinumSandboxBackend(ref=WorkspaceRef(provider="platinum", id="../sbx_1"))
    with pytest.raises(ValueError, match="working_dir"):
        PlatinumSandboxBackend(working_dir="relative")
    with pytest.raises(TypeError):
        PlatinumSandboxBackend(env={"A": 1})  # type: ignore[dict-item]
    with pytest.raises(ValueError):
        PlatinumSandboxBackend(env={"A=B": "x"})
    with pytest.raises(ValueError, match="not both"):
        PlatinumSandboxBackend(client=fake.client(), token="t")
    with pytest.raises(ValueError, match="its own argument"):
        PlatinumSandboxBackend(create_options={"cpu": 2})


def test_asyncio_is_required() -> None:
    with pytest.raises(UserError, match="asyncio"):
        ppa._require_asyncio()  # no event loop at all, as under Trio


# ── lifecycle ────────────────────────────────────────────────────────────────


def test_the_first_operation_creates_one_sandbox_even_when_concurrent(fake: FakePlatinum, work: Path) -> None:
    backend = PlatinumSandboxBackend(client=fake.client(), template="pt-base", cpu=1, ram_mb=1024, disk_gb=10,
                                     env={"A": "b"}, working_dir=str(work), create_options={"auto_stop_minutes": 5})
    ws = Workspace(backend)

    async def go() -> None:
        await asyncio.gather(*(ws.write_text(f"f{i}.txt", str(i)) for i in range(5)))

    run(go())
    creates = fake.calls("POST", "/v1/sandboxes")
    assert len(creates) == 1
    body, query = creates[0][3], creates[0][2]
    assert body["name"].startswith("pydantic-ai-") and len(body["name"]) == len("pydantic-ai-") + 12
    assert {k: body[k] for k in ("template", "cpu", "ram_mb", "disk_gb", "env", "auto_stop_minutes")} == {
        "template": "pt-base", "cpu": 1, "ram_mb": 1024, "disk_gb": 10, "env": {"A": "b"}, "auto_stop_minutes": 5}
    assert query["wait_for_state"] == ["running"]
    sid = next(iter(fake.sandboxes))
    assert backend.ref == WorkspaceRef(provider="platinum", id=sid)
    assert sorted(p.name for p in work.iterdir()) == [f"f{i}.txt" for i in range(5)]
    assert not fake.calls("PATCH", "/env")  # a new sandbox gets its env at create


def test_attaching_starts_a_stopped_sandbox_and_sets_its_env(fake: FakePlatinum, work: Path) -> None:
    sid = fake.add("stopped")
    backend = PlatinumSandboxBackend(client=fake.client(), ref=WorkspaceRef(provider="platinum", id=sid),
                                     env={"K": "v"}, working_dir=str(work))
    result = run(backend.run(["sh", "-c", 'printf "%s" "$K"'], timeout=10))
    assert result.stdout == "v"
    assert fake.calls("POST", "/start") and fake.sandboxes[sid]["env"] == {"K": "v"}
    assert backend.ref == WorkspaceRef(provider="platinum", id=sid) and not fake.calls("POST", "/v1/sandboxes")


def test_attaching_to_a_sandbox_that_is_gone_raises_unavailable(fake: FakePlatinum) -> None:
    for state in ("deleted-404", "failed", "lost"):
        sid = fake.add("deleted" if state == "deleted-404" else state)
        backend = PlatinumSandboxBackend(client=fake.client(), ref=WorkspaceRef(provider="platinum", id=sid))
        with pytest.raises(WorkspaceUnavailableError, match="workspace='new'"):
            run(backend.working_dir())
    assert not fake.calls("POST", "/v1/sandboxes")  # never a replacement


def test_a_create_whose_reply_was_lost_finds_its_sandbox_by_name(fake: FakePlatinum, work: Path) -> None:
    def name_taken(body: dict[str, Any]) -> httpx.Response:
        fake.add("running", body["name"])  # an earlier attempt made it
        return fake._err(409, "name_taken", "name in use")

    fake.create_hook = name_taken
    backend = PlatinumSandboxBackend(client=fake.client(), working_dir=str(work))
    assert run(backend.run(["true"], timeout=5)).exit_code == 0
    assert backend.ref is not None and fake.sandboxes[backend.ref.id]["name"].startswith("pydantic-ai-")
    assert len(fake.sandboxes) == 1


def test_refused_creates_and_rejected_tokens_end_the_run(fake: FakePlatinum) -> None:
    fake.create_hook = lambda body: fake._err(404, "template_not_found", "no template nope")
    with pytest.raises(WorkspaceUnavailableError, match="no template nope"):
        run(PlatinumSandboxBackend(client=fake.client(), template="nope").working_dir())
    fake.create_hook = lambda body: fake._err(401, "unauthorized", "bad key")
    with pytest.raises(WorkspaceUnavailableError, match="refused the API token"):
        run(PlatinumSandboxBackend(client=fake.client()).working_dir())
    fake.create_hook = lambda body: fake._err(503, "unavailable", "busy")
    with pytest.raises(Exception) as caught:  # transient: propagates as itself, for a durable engine to retry
        run(PlatinumSandboxBackend(client=fake.client()).working_dir())
    assert not isinstance(caught.value, WorkspaceError)


def test_a_sandbox_stopped_meanwhile_is_started_and_the_operation_runs_once_more(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    run(backend.working_dir())
    assert backend.ref is not None
    fake.sandboxes[backend.ref.id]["state"] = "stopped"
    assert run(backend.run(["echo", "back"], timeout=5)).stdout == "back\n"
    assert len(fake.calls("POST", "/start")) == 1


def test_operations_on_a_deleted_sandbox_raise_unavailable(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    run(backend.working_dir())
    run(backend.delete_sandbox())
    run(backend.delete_sandbox())  # already gone: quiet
    for op in (backend.run(["true"], timeout=5), backend.read_bytes(str(work / "x")), backend.stat(str(work))):
        with pytest.raises(WorkspaceUnavailableError):
            run(op)


# ── commands ─────────────────────────────────────────────────────────────────


def test_a_short_command_is_one_exec_in_the_working_dir(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    r = run(backend.run(["sh", "-c", 'printf "%s|" "$X"; pwd; printf err >&2; exit 3'], env={"X": "y"}, timeout=10))
    assert (r.exit_code, r.stdout, r.stderr) == (3, f"y|{work}\n", "err")
    _m, _p, _q, body = fake.calls("POST", "/exec")[-1]
    assert body["cmd"][:5] == ["sh", "-c", ppa._LAUNCH, "sh", str(work)]
    assert body["cmd"][5].startswith(ppa._SCRATCH_ROOT + "/.pydantic-ai-run-")  # the stop claim
    assert body["cmd"][6:9] == ["env", "--", "X=y"] and body["timeout_ms"] == 10_000
    assert run(backend.run("echo $((6 * 7))", shell=True, timeout=80)).stdout == "42\n"
    assert not fake.calls("POST", "/processes")
    assert list(Path(ppa._SCRATCH_ROOT).iterdir()) == []  # claims are removed


def test_a_long_or_unbounded_command_is_a_managed_process(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    r = run(backend.run(["sh", "-c", 'printf "%s" "$X"; printf e >&2; exit 4'], env={"X": "native"}))
    assert (r.exit_code, r.stdout, r.stderr) == (4, "native", "e")
    start = fake.calls("POST", "/processes")[0][3]
    assert start["cmd"][:6] == ["sh", "-c", ppa._LAUNCH, "sh", str(work), ""]  # no claim: killed by handle
    assert start["env"] == {"X": "native"} and "timeout_ms" not in start
    run(backend.run(["true"], timeout=81))
    assert fake.calls("POST", "/processes")[1][3]["timeout_ms"] == 81_000
    assert len(fake.calls("POST", "/exec")) == 0


def test_bad_arguments_raise_type_or_value_errors(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    for command, shell in (("true", False), (["true"], True), ([], False), (b"true", True), ([1], False)):
        with pytest.raises(TypeError):
            run(backend.run(command, shell=shell))  # type: ignore[arg-type]
    for timeout in (0, -1, float("inf"), float("nan")):
        with pytest.raises(ValueError):
            run(backend.run(["true"], timeout=timeout))
    with pytest.raises(ValueError):
        run(backend.run(["true"], env={"": "x"}))
    assert fake.requests == []  # refused before any request


def test_exit_codes_follow_sh(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    assert run(backend.run(["pydantic-ai-missing-program"], timeout=5)).exit_code == 127
    assert run(backend.run(["pydantic-ai-missing-program"])).exit_code == 127
    r = run(backend.run(["-x"], timeout=5))  # named like an option: resolved, not read as one by `exec`
    assert r.exit_code == 127 and "-x: not found" in r.stderr
    assert run(backend.run("kill -TERM $$", shell=True, timeout=5)).exit_code == 143
    assert run(backend.run(["sh", "-c", "read v || printf eof"], timeout=5)).stdout == "eof"  # stdin at EOF


def test_a_timeout_raises_with_the_output_so_far(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    with pytest.raises(WorkspaceTimeoutError) as caught:
        run(backend.run(["sh", "-c", "echo early; sleep 30"], timeout=0.5))
    assert caught.value.stdout == "early\n"
    stops = [c for c in fake.commands() if c[:3] == ["sh", "-c", ppa._STOP]]
    assert len(stops) == 1  # removes the claim of the killed launcher
    assert list(Path(ppa._SCRATCH_ROOT).iterdir()) == []
    fake.exec_hook = lambda argv, ms: {"ok": False, "stdout": "partial\n", "exit_code": -1, "timed_out": True}
    with pytest.raises(WorkspaceTimeoutError) as caught:
        run(backend.run(["sleep", "999"], timeout=120))  # managed: the guest deadline fired
    assert caught.value.stdout == "partial\n"


def test_a_lost_exec_reply_is_a_timeout_and_a_connection_that_never_opened_is_transient(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    run(backend.working_dir())
    fake.exec_hook = lambda argv, ms: {"raise": httpx.ReadTimeout("slow")} if argv[6:] == ["true"] else None
    with pytest.raises(WorkspaceTimeoutError, match="did not answer"):
        run(backend.run(["true"], timeout=5))
    assert any(c[:3] == ["sh", "-c", ppa._STOP] for c in fake.commands())  # it may still be running: stopped
    stops = len([c for c in fake.commands() if c[:3] == ["sh", "-c", ppa._STOP]])
    fake.exec_hook = lambda argv, ms: {"raise": httpx.ConnectTimeout("down")} if argv[6:] == ["true"] else None
    with pytest.raises(PlatinumTimeoutError):  # nothing ran: propagates for a durable engine to retry
        run(backend.run(["true"], timeout=5))
    assert len([c for c in fake.commands() if c[:3] == ["sh", "-c", ppa._STOP]]) == stops


def test_output_over_the_limit_raises(fake: FakePlatinum, work: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    backend = backend_on(fake, work)
    fake.exec_hook = lambda argv, ms: {"http_status": 413, "code": "output_too_large"} if argv[:3] == ["sh", "-c", ppa._LAUNCH] else None
    with pytest.raises(WorkspaceOutputLimitError, match="16 MiB"):
        run(backend.run(["yes"], timeout=5))
    assert len(fake.calls("POST", "/exec")) == 1  # it ran: never sent again
    fake.exec_hook = None
    monkeypatch.setattr(ppa, "_MAX_OUTPUT_BYTES", 10)
    with pytest.raises(WorkspaceOutputLimitError) as caught:
        run(backend.run(["sh", "-c", "printf 0123456789abcdef"]))
    assert caught.value.stdout.startswith("0123456789")
    assert all(p["killed"] for p in fake.procs.values())


def test_output_the_guest_dropped_is_not_a_success(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    tail = base64.b64encode(b"z" * 10).decode()
    fake.exec_hook = lambda argv, ms: {"stream": (
        f'event: stdout\ndata: {{"data": "{tail}", "encoding": "base64", "offset": 262154, "dropped": 262144}}\n\n'
        'event: exit\ndata: {"exit_code": 0, "stdout_offset": 262154, "stderr_offset": 0}\n\n')}
    with pytest.raises(WorkspaceOutputLimitError, match="262144 bytes"):
        run(backend.run(["cat", "big.log"]))


def test_a_cancelled_command_is_stopped(fake: FakePlatinum, work: Path) -> None:
    backend = backend_on(fake, work)
    ws = Workspace(backend)

    async def cancel(timeout: Optional[float]) -> str:
        pid_file = f"pid-{timeout}"
        task = asyncio.ensure_future(backend.run(["sh", "-c", f'echo $$ > {pid_file}; exec sleep 60'], timeout=timeout))
        for _ in range(200):
            if (work / pid_file).exists() and (work / pid_file).read_text().strip():
                break
            await asyncio.sleep(0.02)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return (await ws.read_text(pid_file)).strip()

    pid = int(run(cancel(30)))  # one exec: the stop script kills the launcher's process group
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)
    run(cancel(None))  # a managed process: killed by its handle
    assert all(p["killed"] for p in fake.procs.values())


def test_the_working_dir_is_canonical_created_and_probed_once(fake: FakePlatinum, tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "link").symlink_to(real)
    backend = backend_on(fake, tmp_path, working_dir=str(tmp_path / "link" / "new"))
    assert run(backend.working_dir()) == str(real.resolve() / "new")
    run(backend.working_dir())
    assert [c for c in fake.commands() if c == ["pwd", "-P"]] == [["pwd", "-P"]]
    (tmp_path / "file").write_text("x")
    blocked = backend_on(fake, tmp_path, working_dir=str(tmp_path / "file" / "sub"))
    with pytest.raises(WorkspaceError, match="cannot be entered or created"):
        run(blocked.run(["true"], timeout=5))


# ── files ────────────────────────────────────────────────────────────────────


def test_files_round_trip_and_writes_create_parents(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    run(ws.write_bytes("nested/data.bin", b"\x00workspace\xff"))
    assert run(ws.read_bytes("nested/data.bin")) == b"\x00workspace\xff"
    entry = run(ws.stat("nested/data.bin"))
    assert (entry.name, entry.path, entry.is_dir, entry.size) == ("data.bin", str(work / "nested/data.bin"), False, 11)
    assert run(ws.stat("nested")).is_dir and run(ws.stat("nested")).size is None
    assert run(ws.exists("nested")) and not run(ws.exists("absent")) and not run(ws.exists("nested/data.bin/x"))
    run(ws.make_dir("a/b"))
    run(ws.make_dir("a/b"))
    assert [(e.name, e.is_dir) for e in run(ws.list_dir("."))] == [("a", True), ("nested", True)]


def test_a_large_write_goes_in_parts_sized_to_the_stated_limit(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    fake.max_write_bytes = 1000  # the 413 says so; parts shrink to it
    data = bytes(range(256)) * 10
    run(ws.write_bytes("big.bin", data))
    assert (work / "big.bin").read_bytes() == data
    assert fake.put_sizes[0] == len(data) and all(size <= 1000 for size in fake.put_sizes[1:])
    assert list(Path(ppa._SCRATCH_ROOT).iterdir()) == []  # the parts are removed
    with pytest.raises(IsADirectoryError):
        run(ws.write_bytes(".", data))


def test_a_large_read_uses_ranges(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    work.mkdir(parents=True)
    (work / "big.bin").write_bytes(b"x" * 5000)
    fake.max_read_bytes = 1000
    assert run(ws.read_bytes("big.bin")) == b"x" * 5000
    assert any("offset" in q for _m, _p, q, _b in fake.calls("GET", "/files"))


def test_path_failures_are_the_builtin_errors(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    run(ws.write_text("file", "x"))
    (work / "loop").symlink_to("loop")
    cases: list[tuple[Any, type[OSError]]] = [
        (ws.read_bytes("missing"), FileNotFoundError),
        (ws.stat("missing"), FileNotFoundError),
        (ws.list_dir("missing"), FileNotFoundError),
        (ws.remove("missing"), FileNotFoundError),
        (ws.read_bytes("."), IsADirectoryError),
        (ws.write_bytes(".", b"x"), IsADirectoryError),
        (ws.list_dir("file"), NotADirectoryError),
        (ws.write_bytes("file/child", b"x"), NotADirectoryError),
        (ws.make_dir("file/child"), NotADirectoryError),
        (ws.make_dir("file"), FileExistsError),
        (ws.read_bytes("file/child"), NotADirectoryError),
    ]
    for op, kind in cases:
        with pytest.raises(kind) as caught:
            run(op)
        assert type(caught.value) is kind and caught.value.filename
    with pytest.raises(OSError) as loop:
        run(ws.stat("loop"))
    assert loop.value.errno == errno.ELOOP and not run(ws.exists("loop"))


def test_listings_follow_symlinks(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    (work / "dir").mkdir(parents=True)
    (work / "file").write_bytes(b"1234")
    (work / "file").chmod(0o777)  # a file whose mode looks like a link's: stat-ed, still a file
    (work / "dirlink").symlink_to(work / "dir")
    (work / "filelink").symlink_to("file")
    (work / "dangling").symlink_to("nowhere")
    (work / "loop").symlink_to("loop")
    entries = [(e.name, e.path, e.is_dir, e.size) for e in run(ws.list_dir("."))]
    assert entries == [
        ("dangling", str(work / "dangling"), False, None),
        ("dir", str(work / "dir"), True, None),
        ("dirlink", str(work / "dirlink"), True, None),
        ("file", str(work / "file"), False, 4),
        ("filelink", str(work / "filelink"), False, 4),
        ("loop", str(work / "loop"), False, None),
    ]


def test_a_listing_over_the_reply_cap_is_read_from_a_file(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    (work / "d" / "sub").mkdir(parents=True)
    for name in ("a", "b c", "z"):
        (work / "d" / name).write_text(name)
    fake.max_list_entries = 1
    assert [(e.name, e.is_dir) for e in run(ws.list_dir("d"))] == [("a", False), ("b c", False), ("sub", True), ("z", False)]
    with pytest.raises(NotADirectoryError):
        run(ws.list_dir("d/a"))
    assert list(Path(ppa._SCRATCH_ROOT).iterdir()) == []


def test_remove_deletes_files_links_and_trees_but_never_the_working_dir(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    run(ws.write_text("tree/nested/file", "x"))
    run(ws.write_text("file", "x"))
    (work / "link").symlink_to(work / "tree")
    run(ws.remove("link"))
    assert (work / "tree" / "nested" / "file").exists()  # a link is removed itself
    run(ws.remove("file"))
    run(ws.remove("tree"))
    assert sorted(os.listdir(work)) == []
    for path in (".", str(work), str(work.parent), "/"):
        with pytest.raises(ValueError, match="workspace root"):
            run(ws.remove(path))
    assert work.exists()


def test_a_fifo_is_refused_instead_of_read(fake: FakePlatinum, work: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ppa, "_FIFO_PROBE_AFTER_S", 0.05)
    ws = Workspace(backend_on(fake, work))
    work.mkdir(parents=True)
    os.mkfifo(work / "fifo")
    with pytest.raises(OSError, match="FIFO"):
        run(asyncio.wait_for(ws.read_bytes("fifo"), 10))
    assert ["test", "-p", str(work / "fifo")] in fake.commands()


def test_realpath_follows_links_like_os_path_realpath(fake: FakePlatinum, work: Path) -> None:
    ws = Workspace(backend_on(fake, work))
    (work / "a" / "b").mkdir(parents=True)
    (work / "a" / "rel").symlink_to("b")
    (work / "a" / "up").symlink_to("../out")
    assert run(ws.realpath("a/rel/missing")) == str(work / "a/b/missing")
    assert run(ws.realpath("a/up/..")) == str(work)
    assert run(ws.realpath(".")) == str(work)
    assert not fake.calls("POST", "/processes")  # bounded: one exec each


# ── the capability ───────────────────────────────────────────────────────────


def test_get_workspace_answers_for_platinum_refs_only(fake: FakePlatinum) -> None:
    capability: PlatinumSandbox[None] = PlatinumSandbox(client=fake.client(), template="pt-base", cpu=2)
    ctx: Any = type("Ctx", (), {"run_id": "r1"})()
    fresh = capability.get_workspace(ctx, ref=None)
    assert isinstance(fresh, PlatinumSandboxBackend) and fresh.ref is None and fresh._cpu == 2
    own = capability.get_workspace(ctx, ref=WorkspaceRef(provider="platinum", id="sbx_9"))
    assert isinstance(own, PlatinumSandboxBackend) and own.ref == WorkspaceRef(provider="platinum", id="sbx_9")
    assert capability.get_workspace(ctx, ref=WorkspaceRef(provider="e2b", id="x")) is None
    with pytest.raises(ValueError):
        capability.get_workspace(ctx, ref=WorkspaceRef(provider="platinum", id="a/b"))
    assert fake.requests == []  # no I/O
    wrapped = PlatinumSandbox(client=fake.client(), authority="none").get_workspace(ctx, ref=None)
    assert isinstance(wrapped, AuthorityWorkspace)


def test_capability_settings_are_checked() -> None:
    with pytest.raises(UserError, match="defer_loading"):
        PlatinumSandbox(defer_loading=True)
    with pytest.raises(UserError, match="absolute"):
        PlatinumSandbox(working_dir="rel")
    with pytest.raises(UserError, match="not expanded"):
        PlatinumSandbox(path_authority={"~/x": "none"})
    with pytest.raises(UserError, match="env"):
        PlatinumSandbox(env={"A": 1})  # type: ignore[dict-item]
    with pytest.raises(UserError, match="its own argument"):
        PlatinumSandbox(create_options={"cpu": 2})
    spec = PlatinumSandbox.from_spec(template="pt-base", cpu=1, working_dir="/srv")
    assert (spec.template, spec.cpu, spec.working_dir, spec.client, spec.token) == ("pt-base", 1, "/srv", None, None)
    assert "token" not in repr(PlatinumSandbox(token="secret-token")) and "secret-token" not in repr(PlatinumSandbox(token="secret-token"))


def test_create_options_errors_say_what_works() -> None:
    # The capability has no `name` argument and neither class has `wait_*` ones, yet each was refused
    # with "pass it as its own argument" (docs e2e, 2026-11-27).
    with pytest.raises(UserError, match="names each run's sandbox") as ei:
        PlatinumSandbox(create_options={"name": "mine"})
    assert "own argument" not in str(ei.value) and "metadata" in str(ei.value)
    for options in ({"wait_for_running": False}, {"wait_timeout_ms": 1}):
        with pytest.raises(UserError, match="start_timeout"):
            PlatinumSandbox(create_options=options)
        with pytest.raises(ValueError, match="start_timeout"):
            PlatinumSandboxBackend(create_options=options)
    with pytest.raises(ValueError, match="pass 'name' as its own argument"):
        PlatinumSandboxBackend(create_options={"name": "mine"})


def test_an_agent_runs_its_tools_in_the_sandbox(fake: FakePlatinum, work: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(ppa, "AsyncPlatinum", fake.client)  # the capability opens its own client per run
    sandbox: PlatinumSandbox[None] = PlatinumSandbox(token="tok", api_url=API, working_dir=str(work), cpu=1)

    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls = sum(1 for m in messages if isinstance(m, ModelResponse) for p in m.parts if isinstance(p, ToolCallPart))
        steps = [("save", {"path": "notes/hi.txt", "text": "hi from the agent"}), ("shell", {"command": "cat notes/hi.txt; pwd"})]
        if calls < len(steps):
            return ModelResponse(parts=[ToolCallPart(tool_name=steps[calls][0], args=steps[calls][1], tool_call_id=f"c{calls}")])
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(FunctionModel(model), capabilities=[sandbox])
    outputs: list[str] = []

    @agent.tool
    async def save(ctx: RunContext[None], path: str, text: str) -> str:
        await ctx.workspace.write_text(path, text)
        return "saved"

    @agent.tool
    async def shell(ctx: RunContext[None], command: str) -> str:
        result = await ctx.workspace.run(command, shell=True, timeout=10)
        outputs.append(result.stdout)
        return result.stdout

    result = agent.run_sync("save a note and show it")
    assert result.output == "done" and outputs == [f"hi from the agent{work}\n"]
    assert result.workspace.ref is not None and result.workspace.ref.provider == "platinum"
    assert (work / "notes" / "hi.txt").read_text() == "hi from the agent"
    assert len(fake.calls("POST", "/v1/sandboxes")) == 1
    assert fake.clients and all(c._http.is_closed for c in fake.clients)  # closed when the run ended

    # The next run continues in the same sandbox from the history, and the sandbox is deleted on request.
    second = agent.run_sync("again", message_history=result.all_messages())
    assert second.workspace.ref == result.workspace.ref and len(fake.calls("POST", "/v1/sandboxes")) == 1
    run(sandbox.destroy(result.workspace.ref))
    run(sandbox.destroy(result.workspace.ref))  # already gone: quiet
    assert fake.sandboxes[result.workspace.ref.id]["state"] == "deleted"
    assert not fake.calls("POST", "/start")
