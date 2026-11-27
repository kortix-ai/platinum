"""Offline tests for platinum.adk, the ADK plugin and environment.

Every request goes to FakePlatinum through httpx.MockTransport. Its "guest" is this machine: exec and managed processes
run the command the module sends as a local subprocess in its own process group (so the module's real `sh` launcher
and the `python3` it runs execute), and the filesystem API reads and writes real files, answering with the error codes
and wording Platinum's API uses. Tests only touch paths under pytest's tmp_path. ADK agents run with a scripted model
(a BaseLlm subclass). Skipped when google-adk is not installed.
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
import time
from pathlib import Path
from typing import Any, AsyncGenerator, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

pytest.importorskip("google.adk.environment")

from google.adk.agents import Agent  # noqa: E402
from google.adk.apps import App  # noqa: E402
from google.adk.environment import BaseEnvironment  # noqa: E402
from google.adk.models.base_llm import BaseLlm  # noqa: E402
from google.adk.models.llm_request import LlmRequest  # noqa: E402
from google.adk.models.llm_response import LlmResponse  # noqa: E402
from google.adk.plugins.base_plugin import BasePlugin  # noqa: E402
from google.adk.runners import InMemoryRunner  # noqa: E402
from google.adk.tools.base_tool import BaseTool  # noqa: E402
from google.adk.tools.environment import EnvironmentToolset  # noqa: E402
from google.genai import types  # noqa: E402

import platinum.adk as padk  # noqa: E402
from platinum.adk import OutputTooLargeError, PlatinumEnvironment, PlatinumPlugin  # noqa: E402
from platinum.aio import AsyncPlatinum, AsyncSandbox  # noqa: E402

API = "http://pt.test"
TOOL_NAMES = ["execute_command_in_platinum", "execute_code_in_platinum", "write_file_to_platinum",
              "read_file_from_platinum", "list_files_in_platinum", "delete_platinum_sandbox"]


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
        #: request body -> a create response to answer instead of making a sandbox.
        self.create_hook: Optional[Callable[[dict[str, Any]], Optional[httpx.Response]]] = None
        self.max_read_bytes = 256 * 1024 * 1024
        self.max_write_bytes = 16 * 1024 * 1024 - 4096
        self.put_sizes: list[int] = []
        self.clients: list[AsyncPlatinum] = []
        self._n = 0

    def _next(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}{self._n:04d}"

    def client(self, token: Optional[str] = None, api_url: Optional[str] = None) -> AsyncPlatinum:
        client = AsyncPlatinum(token="tok", api_url=API, transport=httpx.MockTransport(self.handler), retries=0)
        self.clients.append(client)
        return client

    def add(self, state: str = "running", name: Optional[str] = None) -> str:
        sid = self._next("sbx_")
        self.sandboxes[sid] = {"state": state, "name": name, "env": {}, "body": None, "query": None}
        return sid

    def calls(self, method: str, suffix: str = "") -> list[tuple[str, str, dict[str, list[str]], Any]]:
        return [r for r in self.requests if r[0] == method and r[1].endswith(suffix)]

    def live(self) -> list[str]:
        return [k for k, v in self.sandboxes.items() if v["state"] != "deleted"]

    @staticmethod
    def _err(status: int, code: str, message: str = "", **extra: Any) -> httpx.Response:
        return httpx.Response(status, json={"code": code, "error": message or code, **extra})

    # ── guest ──
    @staticmethod
    async def run_local(argv: list[str], timeout_ms: Optional[int], env: Optional[dict[str, str]] = None) -> dict[str, Any]:
        proc = await asyncio.create_subprocess_exec(
            *argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
            env={**os.environ, **(env or {})})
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
        await asyncio.wait_for(readers, 5)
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
        assert rest[1:] == ["stream"], rest
        result = await proc["task"]
        if result.get("hang"):
            await asyncio.sleep(3600)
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
            entries = []
            for e in found:
                st = e.stat(follow_symlinks=False)
                entries.append({"name": e.name, "size": st.st_size, "mode": statmod.S_IMODE(st.st_mode),
                                "is_dir": statmod.S_ISDIR(st.st_mode)})
            return httpx.Response(200, json={"ok": True, "entries": entries})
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
            with open(path, "wb") as f:
                f.write(request.content)
            return httpx.Response(200, json={"ok": True, "size": len(request.content), "mode": "644"})
        assert method == "GET"
        if target.is_dir():
            return self._err(404, "not_found", "is a directory")
        try:
            data = target.read_bytes()
        except OSError as e:
            code = "path_not_found" if e.errno == errno.ENOENT else "not_found"
            return self._err(404, code, _go_error("open", path, e))
        if "offset" in query:
            offset, limit = int(query["offset"][0]), int(query["limit"][0])
            chunk = data[offset : offset + limit]
            eof = offset + len(chunk) >= len(data)
            return httpx.Response(206, content=chunk, headers={"x-pt-eof": "true" if eof else "false",
                                                               "x-total-bytes": str(len(data))})
        if len(data) > self.max_read_bytes:
            return self._err(413, "file_too_large", "file too large", size=len(data), max_bytes=self.max_read_bytes)
        return httpx.Response(200, content=data)


class ScriptedModel(BaseLlm):
    """A model that calls the tools in ``steps`` one by one, then answers "done". It records the tool names each
    request declared."""

    steps: list[tuple[str, dict[str, Any]]] = []
    declared: list[list[str]] = []

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False) -> AsyncGenerator[LlmResponse, None]:
        self.declared.append(sorted(llm_request.tools_dict))
        answered = sum(1 for c in llm_request.contents for p in (c.parts or []) if p.function_response)
        if answered < len(self.steps):
            name, args = self.steps[answered]
            call = types.FunctionCall(name=name, args=args, id=f"call_{answered}")
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(function_call=call)]))
        else:
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="done")]))


async def run_agent(runner: InMemoryRunner, prompt: str = "go") -> list[tuple[str, dict[str, Any]]]:
    """Run one turn; the (tool name, response) of every tool call, in order."""
    session = await runner.session_service.create_session(app_name=runner.app_name, user_id="u")
    out: list[tuple[str, dict[str, Any]]] = []
    message = types.Content(role="user", parts=[types.Part(text=prompt)])
    async for event in runner.run_async(user_id="u", session_id=session.id, new_message=message):
        for response in event.get_function_responses():
            out.append((response.name or "", dict(response.response or {})))
    return out


@pytest.fixture(autouse=True)
def scratch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Upload parts and execute_code programs go under tmp_path, not the machine's /tmp."""
    root = tmp_path / "scratch"
    root.mkdir()
    monkeypatch.setattr(padk, "_SCRATCH_ROOT", str(root))
    return root


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakePlatinum:
    fake = FakePlatinum()
    # An environment without `client=` opens its own AsyncPlatinum (one per event loop): route those to the fake.
    monkeypatch.setattr(padk, "AsyncPlatinum", fake.client)
    return fake


@pytest.fixture
def work(tmp_path: Path) -> Path:
    return (tmp_path / "work").resolve()


def env_on(fake: FakePlatinum, work: Path, **kwargs: Any) -> PlatinumEnvironment:
    kwargs.setdefault("working_dir", str(work))
    return PlatinumEnvironment(**kwargs)


def plugin_on(fake: FakePlatinum, work: Path, **kwargs: Any) -> PlatinumPlugin:
    kwargs.setdefault("working_dir", str(work))
    return PlatinumPlugin(**kwargs)


def tool(plugin: PlatinumPlugin, name: str) -> BaseTool:
    return next(t for t in plugin.get_tools() if t.name == name)


def call(plugin: PlatinumPlugin, name: str, **args: Any) -> dict[str, Any]:
    """A tool call as ADK makes it (the tools do not use the context)."""
    return run(tool(plugin, name).run_async(args=args, tool_context=None))  # type: ignore[arg-type]


# ── module and construction ──────────────────────────────────────────────────


def test_importing_platinum_does_not_import_google_adk() -> None:
    code = "import sys, platinum, platinum.aio; sys.exit(1 if any(m == 'google.adk' or m.startswith('google.adk.') for m in sys.modules) else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0


def test_the_plugin_and_environment_are_adk_types_and_build_without_io(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    assert isinstance(plugin, BasePlugin) and plugin.name == "platinum_plugin"
    assert isinstance(plugin.environment, BaseEnvironment)
    tools = plugin.get_tools()
    assert [t.name for t in tools] == TOOL_NAMES and all(isinstance(t, BaseTool) for t in tools)
    declarations = {t.name: t._get_declaration() for t in tools}
    required = {name: (d.parameters.required if d and d.parameters else None) for name, d in declarations.items()}
    assert required == {"execute_command_in_platinum": ["command"], "execute_code_in_platinum": ["code"],
                        "write_file_to_platinum": ["file_path", "content"], "read_file_from_platinum": ["file_path"],
                        "list_files_in_platinum": None, "delete_platinum_sandbox": None}
    assert all(d is not None and d.description for d in declarations.values())
    assert plugin.sandbox_id is None and plugin.environment.working_dir == work
    assert fake.requests == [] and fake.clients == []


def test_the_environment_takes_the_run_context_adk_passes(fake: FakePlatinum, work: Path) -> None:
    # ADK 2.15 passes `ctx=` to these methods and wraps an override without it, with a DeprecationWarning.
    code = ("import sys, warnings\n"
            "with warnings.catch_warnings(record=True) as w:\n"
            "    warnings.simplefilter('always')\n"
            "    import platinum.adk\n"
            "sys.exit(1 if any('PlatinumEnvironment overrides' in str(x.message) for x in w) else 0)")
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
    env = env_on(fake, work)
    run(env.initialize(ctx=None))
    assert run(env.execute("echo ok", timeout=10, ctx=None)).stdout == "ok\n"
    run(env.write_file("ctx.txt", "x", ctx=None))
    assert run(env.read_file("ctx.txt", ctx=None)) == b"x"


def test_arguments_are_checked_when_built(fake: FakePlatinum) -> None:
    client = fake.client()
    with pytest.raises(ValueError, match="either `sandbox` or `sandbox_id`"):
        PlatinumEnvironment(sandbox=AsyncSandbox(client, "sbx_1"), sandbox_id="sbx_1")
    with pytest.raises(ValueError, match="not both"):
        PlatinumEnvironment(client=client, token="t")
    with pytest.raises(ValueError, match="invalid sandbox_id"):
        PlatinumEnvironment(sandbox_id="../sbx_1")
    with pytest.raises(ValueError, match="working_dir"):
        PlatinumEnvironment(working_dir="relative")
    with pytest.raises(TypeError):
        PlatinumEnvironment(env={"A": 1})  # type: ignore[dict-item]
    with pytest.raises(ValueError):
        PlatinumEnvironment(env={"A=B": "x"})
    with pytest.raises(ValueError, match="its own argument"):
        PlatinumEnvironment(create_options={"cpu": 2})
    # wait_* are not arguments of either class: the message names the one that is.
    with pytest.raises(ValueError, match="set start_timeout"):
        PlatinumEnvironment(create_options={"wait_timeout_ms": 1000})
    with pytest.raises(ValueError, match="`environment` or the sandbox options"):
        PlatinumPlugin(environment=PlatinumEnvironment(), cpu=2)
    for bad in ({"max_output_chars": 0}, {"command_timeout": 0}, {"command_timeout": float("inf")}):
        with pytest.raises(ValueError):
            PlatinumPlugin(**bad)  # type: ignore[arg-type]


# ── lifecycle ────────────────────────────────────────────────────────────────


def test_the_first_tool_calls_create_one_sandbox_even_when_concurrent(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work, template="pt-base", cpu=1, ram_mb=1024, disk_gb=10, env={"A": "b"},
                       create_options={"auto_stop_minutes": 5, "metadata": {"k": "v"}})
    write = tool(plugin, "write_file_to_platinum")

    async def go() -> list[Any]:
        return await asyncio.gather(*(write.run_async(args={"file_path": f"f{i}.txt", "content": str(i)},
                                                      tool_context=None) for i in range(5)))  # type: ignore[arg-type]

    assert all(r["status"] == "ok" for r in run(go()))
    creates = fake.calls("POST", "/v1/sandboxes")
    assert len(creates) == 1
    body, query = creates[0][3], creates[0][2]
    assert body["name"].startswith("adk-") and len(body["name"]) == len("adk-") + 12
    assert {k: body[k] for k in ("template", "cpu", "ram_mb", "disk_gb", "env", "auto_stop_minutes", "metadata")} == {
        "template": "pt-base", "cpu": 1, "ram_mb": 1024, "disk_gb": 10, "env": {"A": "b"}, "auto_stop_minutes": 5,
        "metadata": {"k": "v"}}
    assert query["wait_for_state"] == ["running"]
    assert plugin.sandbox_id == fake.live()[0]
    assert sorted(p.name for p in work.iterdir()) == [f"f{i}.txt" for i in range(5)]


def test_close_deletes_a_created_sandbox_and_closes_its_own_client(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    command = tool(plugin, "execute_command_in_platinum")

    async def use_and_close() -> Optional[str]:  # one event loop, as in an ADK app
        assert (await command.run_async(args={"command": "true"}, tool_context=None))["status"] == "ok"  # type: ignore[arg-type]
        sid = plugin.sandbox_id
        await plugin.close()
        return sid

    sid = run(use_and_close())
    assert fake.sandboxes[sid]["state"] == "deleted" and plugin.sandbox_id is None
    assert len(fake.clients) == 1 and fake.clients[0]._http.is_closed
    run(plugin.close())  # idempotent: nothing more to delete
    assert len(fake.calls("DELETE", f"/{sid}")) == 1
    # Used again after close, it starts over with a new sandbox.
    assert call(plugin, "execute_command_in_platinum", command="true")["status"] == "ok"
    assert plugin.sandbox_id not in (None, sid)
    run(plugin.close())
    assert fake.live() == []


def test_attaching_starts_a_stopped_sandbox_sets_its_env_and_close_leaves_it(fake: FakePlatinum, work: Path) -> None:
    sid = fake.add("stopped", name="mine")
    env = env_on(fake, work, sandbox_id=sid, env={"K": "v"})
    result = run(env.execute('printf "%s" "$K"', timeout=10))
    assert result.stdout == "v" and env.sandbox_id == sid and not env.owns_sandbox
    assert fake.calls("POST", "/start") and fake.sandboxes[sid]["env"] == {"K": "v"}
    run(env.close())
    assert fake.sandboxes[sid]["state"] == "running" and not fake.calls("POST", "/v1/sandboxes")
    # delete_on_close=True deletes even an attached sandbox; a given handle's client is used and left open.
    client = fake.client()
    env = env_on(fake, work, sandbox=AsyncSandbox(client, sid), delete_on_close=True)
    run(env.initialize())
    run(env.close())
    assert fake.sandboxes[sid]["state"] == "deleted" and not client._http.is_closed


def test_attaching_to_a_sandbox_that_is_gone_raises(fake: FakePlatinum, work: Path) -> None:
    sid = fake.add("failed")
    with pytest.raises(RuntimeError, match="failed and cannot be used"):
        run(env_on(fake, work, sandbox_id=sid).initialize())
    with pytest.raises(Exception, match="not found"):
        run(env_on(fake, work, sandbox_id="sbx_nope").initialize())
    assert not fake.calls("POST", "/v1/sandboxes")  # never a replacement


def test_a_create_whose_reply_was_lost_finds_its_sandbox_by_name(fake: FakePlatinum, work: Path) -> None:
    def name_taken(body: dict[str, Any]) -> httpx.Response:
        fake.add("running", body["name"])  # an earlier attempt made it
        return fake._err(409, "name_taken", "name in use")

    fake.create_hook = name_taken
    env = env_on(fake, work)
    assert run(env.execute("true", timeout=5)).exit_code == 0
    assert env.sandbox_id is not None and fake.sandboxes[env.sandbox_id]["name"].startswith("adk-")
    assert len(fake.sandboxes) == 1 and env.owns_sandbox


def test_a_sandbox_stopped_meanwhile_is_started_and_the_operation_runs_once_more(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    run(env.initialize())
    assert env.sandbox_id is not None
    fake.sandboxes[env.sandbox_id]["state"] = "stopped"
    assert run(env.execute("echo back", timeout=5)).stdout == "back\n"
    assert len(fake.calls("POST", "/start")) == 1


def test_operations_on_a_sandbox_deleted_elsewhere_say_so(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    run(env.initialize())
    assert env.sandbox_id is not None
    fake.sandboxes[env.sandbox_id]["state"] = "deleted"
    with pytest.raises(RuntimeError, match="no longer exists"):
        run(env.execute("true", timeout=5))


# ── commands ─────────────────────────────────────────────────────────────────


def test_a_short_command_is_one_exec_in_the_working_dir_with_the_sandbox_env(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work, env={"A": "b"})
    r = run(env.execute('printf "%s|" "$A"; pwd; printf err >&2; exit 3', timeout=30))
    assert (r.exit_code, r.stdout, r.stderr, r.timed_out) == (3, f"b|{work}\n", "err", False)
    _m, _p, _q, body = fake.calls("POST", "/exec")[-1]
    assert body["cmd"][:5] == ["sh", "-c", padk._LAUNCH, "sh", str(work)] and body["timeout_ms"] == 30_000
    assert work.is_dir()  # created by the launcher
    if shutil.which("bash"):
        assert run(env.execute("[[ 6 -gt 5 ]] && echo bash", timeout=5)).stdout == "bash\n"
    assert not fake.calls("POST", "/processes")


def test_a_long_or_unbounded_command_is_a_managed_process(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    r = run(env.execute("printf out; printf e >&2; exit 4"))
    assert (r.exit_code, r.stdout, r.stderr) == (4, "out", "e")
    start = fake.calls("POST", "/processes")[0][3]
    assert start["cmd"][:5] == ["sh", "-c", padk._LAUNCH, "sh", str(work)] and "timeout_ms" not in start
    run(env.execute("true", timeout=81))
    assert fake.calls("POST", "/processes")[1][3]["timeout_ms"] == 81_000
    assert not fake.calls("POST", "/exec")


def test_a_timeout_keeps_the_early_output_on_both_paths(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    started = time.monotonic()
    r = run(env.execute("echo early; sleep 5", timeout=1))
    assert (r.timed_out, r.exit_code, r.stdout) == (True, padk.TIMEOUT_EXIT_CODE, "early\n")
    assert time.monotonic() - started < 4
    fake.exec_hook = lambda argv, ms: {"stdout": "partial\n", "timed_out": True} if ms == 90_000 else None
    r = run(env.execute("sleep 100", timeout=90))
    assert (r.timed_out, r.exit_code, r.stdout) == (True, padk.TIMEOUT_EXIT_CODE, "partial\n")


def test_output_over_the_limit_raises_instead_of_running_twice(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    fake.exec_hook = lambda argv, ms: {"http_status": 413, "code": "output_too_large"}
    with pytest.raises(OutputTooLargeError, match="16 MiB"):
        run(env.execute("yes", timeout=5))
    assert len(fake.calls("POST", "/exec")) == 1


def test_a_cwd_and_a_working_dir_that_cannot_be_entered(fake: FakePlatinum, work: Path, tmp_path: Path) -> None:
    env = env_on(fake, work)
    assert run(env.run_command("pwd", cwd="sub/dir", timeout=5)).stdout == f"{work}/sub/dir\n"
    blocked = tmp_path / "file"
    blocked.write_text("x")
    with pytest.raises(NotADirectoryError):
        run(env_on(fake, blocked).execute("true", timeout=5))


# ── files ────────────────────────────────────────────────────────────────────


def test_files_round_trip_with_relative_and_absolute_paths(fake: FakePlatinum, work: Path, tmp_path: Path) -> None:
    env = env_on(fake, work)
    run(env.write_file("a/b/c.txt", "héllo"))
    assert (work / "a/b/c.txt").read_text() == "héllo"
    assert run(env.read_file(Path("a/b/c.txt"))) == "héllo".encode()
    run(env.write_file(str(tmp_path / "abs.bin"), b"\x00\x01"))
    assert run(env.read_file(str(tmp_path / "abs.bin"))) == b"\x00\x01"
    assert env.resolve("x/../y") == f"{work}/y" and env.resolve("/etc//hosts") == "/etc/hosts"
    with pytest.raises(FileNotFoundError):
        run(env.read_file("missing.txt"))
    with pytest.raises(IsADirectoryError):
        run(env.read_file("a"))
    with pytest.raises(ValueError):
        env.resolve("bad\0path")


def test_an_upload_past_one_request_moves_in_parts_sized_to_the_413(fake: FakePlatinum, work: Path, scratch: Path,
                                                                    monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(padk, "_MAX_UPLOAD_PART_BYTES", 1000)
    fake.max_write_bytes = 300
    data = os.urandom(2500)
    env = env_on(fake, work)
    run(env.write_file("big.bin", data))
    assert (work / "big.bin").read_bytes() == data
    assert max(s for s in fake.put_sizes if s <= 300) == 300 and sum(s for s in fake.put_sizes if s <= 300) == 2500
    assert list(scratch.iterdir()) == []  # the parts are removed


def test_a_read_past_one_reads_cap_is_ranged(fake: FakePlatinum, work: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(padk, "_MAX_RANGE_READ_BYTES", 1000)
    fake.max_read_bytes = 500
    data = os.urandom(2600)
    work.mkdir()
    (work / "big.bin").write_bytes(data)
    assert run(env_on(fake, work).read_file("big.bin")) == data
    assert len([r for r in fake.calls("GET", "/files") if "offset" in r[2]]) == 3


def test_listings_follow_symlinks(fake: FakePlatinum, work: Path) -> None:
    (work / "dir").mkdir(parents=True)
    (work / "f.txt").write_text("abc")
    (work / "link").symlink_to(work / "dir")
    (work / "dangling").symlink_to(work / "nowhere")
    entries = run(env_on(fake, work).list_dir("."))
    assert [(e["name"], e["is_dir"], e["size"]) for e in entries] == [
        ("dangling", False, None), ("dir", True, None), ("f.txt", False, 3), ("link", True, None)]


# ── the tools ────────────────────────────────────────────────────────────────


def test_the_command_tool_reports_exit_codes_and_timeouts(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    ok = call(plugin, "execute_command_in_platinum", command="echo hi; echo warn >&2")
    assert ok == {"status": "ok", "exit_code": 0, "stdout": "hi\n", "stderr": "warn\n"}
    assert fake.calls("POST", "/processes")[0][3]["timeout_ms"] == 300_000  # the plugin's default timeout
    failed = call(plugin, "execute_command_in_platinum", command="exit 7", timeout=5)
    assert failed["status"] == "error" and failed["exit_code"] == 7
    assert call(plugin, "execute_command_in_platinum", command="pwd", cwd="sub", timeout=5)["stdout"] == f"{work}/sub\n"
    slow = call(plugin, "execute_command_in_platinum", command="echo early; sleep 5", timeout=1)
    assert slow["timed_out"] and slow["exit_code"] == 124 and slow["stdout"] == "early\n" and "timed out" in slow["error"]


def test_the_code_tool_runs_python_in_the_working_dir_and_removes_its_program(fake: FakePlatinum, work: Path, scratch: Path) -> None:
    plugin = plugin_on(fake, work)
    code = "import os, sys\nprint(os.getcwd(), sys.argv[1:])\nopen('out.txt', 'w').write('42')\nsys.exit(2)\n"
    r = call(plugin, "execute_code_in_platinum", code=code, argv=["a b", "c"], timeout=30)
    assert r["status"] == "error" and r["exit_code"] == 2 and r["stdout"] == f"{work} ['a b', 'c']\n"
    assert (work / "out.txt").read_text() == "42" and list(scratch.iterdir()) == []
    assert call(plugin, "execute_code_in_platinum", code="print(6 * 7)")["stdout"] == "42\n"
    timed_out = call(plugin, "execute_code_in_platinum", code="import time\nprint('x', flush=True)\ntime.sleep(5)", timeout=1)
    assert timed_out["timed_out"] and list(scratch.iterdir()) == []


def test_long_output_is_cut_in_the_middle(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work, max_output_chars=100)
    r = call(plugin, "execute_command_in_platinum", command="echo START; seq 1 2000; echo END", timeout=10)
    assert r["truncated"] and r["stdout"].startswith("START\n") and r["stdout"].endswith("END\n")
    assert "characters omitted" in r["stdout"] and len(r["stdout"]) < 200


def test_the_file_tools(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work, max_output_chars=10)
    assert call(plugin, "write_file_to_platinum", file_path="d/a.txt", content="héllo\n") == {
        "status": "ok", "path": f"{work}/d/a.txt", "bytes": 7}
    assert call(plugin, "write_file_to_platinum", file_path="d/empty.txt", content="")["bytes"] == 0
    assert call(plugin, "read_file_from_platinum", file_path="d/a.txt") == {
        "status": "ok", "path": f"{work}/d/a.txt", "size": 7, "content": "héllo\n"}
    (work / "d/long.txt").write_text("0123456789" * 100)
    long = call(plugin, "read_file_from_platinum", file_path="d/long.txt")
    assert long["truncated"] and long["content"] == "0123456789" and long["size"] == 1000
    ranged = [r for r in fake.calls("GET", "/files") if r[2]["path"] == [f"{work}/d/long.txt"]]
    assert len(ranged) == 1 and ranged[0][2]["limit"] == ["44"]  # one ranged read, not the whole file
    (work / "d/bin").write_bytes(b"\xff\xfe" * 40)
    binary = call(plugin, "read_file_from_platinum", file_path="d/bin")
    assert binary["status"] == "error" and "not UTF-8" in binary["error"]
    listing = call(plugin, "list_files_in_platinum", path="d")
    assert listing["entries"] == [{"name": "a.txt", "type": "file", "size": 7}, {"name": "bin", "type": "file", "size": 80},
                                  {"name": "empty.txt", "type": "file", "size": 0},
                                  {"name": "long.txt", "type": "file", "size": 1000}]
    assert [e["name"] for e in call(plugin, "list_files_in_platinum")["entries"]] == ["d"]  # the working dir


def test_tool_failures_are_returned_to_the_model(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    missing = call(plugin, "read_file_from_platinum", file_path="nope.txt")
    assert missing["status"] == "error" and missing["error"].startswith("FileNotFoundError")
    assert call(plugin, "execute_command_in_platinum")["error"] == "`command` is required and must be a string."
    assert "timeout" in call(plugin, "execute_command_in_platinum", command="true", timeout=-1)["error"]
    assert "argv" in call(plugin, "execute_code_in_platinum", code="pass", argv="x")["error"]
    assert tool(plugin, "read_file_from_platinum")._detect_error_in_response(missing) == "TOOL_ERROR"  # type: ignore[attr-defined]


def test_the_delete_tool_deletes_a_created_sandbox_and_refuses_an_attached_one(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    assert call(plugin, "delete_platinum_sandbox") == {"status": "ok", "deleted": None, "note": "No sandbox had been created yet."}
    call(plugin, "write_file_to_platinum", file_path="a.txt", content="x")
    first = plugin.sandbox_id
    assert call(plugin, "delete_platinum_sandbox") == {"status": "ok", "deleted": first}
    assert fake.sandboxes[first]["state"] == "deleted"
    call(plugin, "execute_command_in_platinum", command="true", timeout=5)  # a new sandbox, with a new name
    assert plugin.sandbox_id not in (None, first)
    assert fake.sandboxes[plugin.sandbox_id]["name"] != fake.sandboxes[first]["name"]
    run(plugin.close())
    sid = fake.add()
    attached = plugin_on(fake, work, sandbox_id=sid)
    refused = call(attached, "delete_platinum_sandbox")
    assert refused["status"] == "error" and fake.sandboxes[sid]["state"] == "running"
    # delete_on_close=True hands the attached sandbox over: the tool deletes it, and the next call makes a new one.
    handed = plugin_on(fake, work, sandbox_id=sid, delete_on_close=True)
    assert call(handed, "delete_platinum_sandbox") == {"status": "ok", "deleted": sid}
    assert call(handed, "execute_command_in_platinum", command="true", timeout=5)["status"] == "ok"
    assert handed.sandbox_id not in (None, sid) and fake.sandboxes[sid]["state"] == "deleted"


# ── through ADK ──────────────────────────────────────────────────────────────


def test_an_agent_runs_the_plugin_tools_and_closing_the_runner_deletes_the_sandbox(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work, cpu=1, ram_mb=1024)
    model = ScriptedModel(model="scripted", steps=[
        ("write_file_to_platinum", {"file_path": "app/hi.py", "content": "print('hi from adk')\n"}),
        ("execute_command_in_platinum", {"command": "python3 app/hi.py", "timeout": 30}),
        ("execute_code_in_platinum", {"code": "import os; print(sorted(os.listdir('app')))"}),
        ("list_files_in_platinum", {"path": "app"}),
        ("read_file_from_platinum", {"file_path": "app/hi.py"}),
    ])
    agent = Agent(name="sandbox_agent", model=model, instruction="Use the sandbox.", tools=plugin.get_tools())
    runner = InMemoryRunner(app=App(name="adk_test", root_agent=agent, plugins=[plugin]))

    async def go() -> list[tuple[str, dict[str, Any]]]:
        try:
            return await run_agent(runner)
        finally:
            await runner.close()

    calls = run(go())
    assert [name for name, _ in calls] == [s[0] for s in model.steps]
    responses = [r for _, r in calls]
    assert all(r["status"] == "ok" for r in responses), responses
    assert responses[1]["stdout"] == "hi from adk\n" and responses[2]["stdout"] == "['hi.py']\n"
    assert responses[3]["entries"] == [{"name": "hi.py", "type": "file", "size": 21}]
    assert responses[4]["content"] == "print('hi from adk')\n"
    assert model.declared[0] == sorted(TOOL_NAMES)
    assert len(fake.calls("POST", "/v1/sandboxes")) == 1 and fake.live() == []  # runner.close() deleted it


def test_adks_environment_toolset_runs_in_the_sandbox(fake: FakePlatinum, work: Path) -> None:
    env = env_on(fake, work)
    model = ScriptedModel(model="scripted", steps=[
        ("WriteFile", {"path": "hello.py", "content": "print('Hello from ADK!')\n"}),
        ("EditFile", {"path": "hello.py", "old_string": "ADK", "new_string": "Platinum"}),
        ("ReadFile", {"path": "hello.py"}),
        ("Execute", {"command": "python3 hello.py && exit 3"}),
    ])
    agent = Agent(name="env_agent", model=model, instruction="Use the environment.",
                  tools=[EnvironmentToolset(environment=env)])
    runner = InMemoryRunner(agent=agent, app_name="adk_env_test")

    async def go() -> list[tuple[str, dict[str, Any]]]:
        try:
            return await run_agent(runner)
        finally:
            await runner.close()

    calls = run(go())
    assert [name for name, _ in calls] == ["WriteFile", "EditFile", "ReadFile", "Execute"]
    assert calls[0][1]["status"] == "ok" and calls[1][1]["status"] == "ok", calls
    assert "Hello from Platinum!" in json.dumps(calls[2][1])
    assert calls[3][1]["stdout"] == "Hello from Platinum!\n" and calls[3][1]["exit_code"] == 3
    assert fake.calls("POST", "/exec")[-1][3]["timeout_ms"] == 30_000  # the toolset's 30 s: one exec request
    assert fake.live() == []  # the runner closed the toolset, which closed the environment


def test_the_sync_runner_reuses_the_sandbox_across_its_event_loops(fake: FakePlatinum, work: Path) -> None:
    plugin = plugin_on(fake, work)
    model = ScriptedModel(model="scripted", steps=[("execute_command_in_platinum", {"command": "echo $$ >> pids; wc -l < pids"})])
    runner = InMemoryRunner(app=App(name="sync", root_agent=Agent(name="a", model=model, tools=plugin.get_tools()), plugins=[plugin]))
    outputs = []
    for _ in range(2):  # Runner.run starts a new event loop per call
        session = run(runner.session_service.create_session(app_name="sync", user_id="u"))
        for event in runner.run(user_id="u", session_id=session.id,
                                new_message=types.Content(role="user", parts=[types.Part(text="go")])):
            outputs += [r.response["stdout"] for r in event.get_function_responses() if r.response]
    assert [o.strip() for o in outputs] == ["1", "2"] and len(fake.calls("POST", "/v1/sandboxes")) == 1
    assert len(fake.clients) == 2  # one client per event loop
    run(runner.close())
    assert fake.live() == []
