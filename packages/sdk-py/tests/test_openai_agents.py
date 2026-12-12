"""Offline tests for platinum.openai_agents, the OpenAI Agents SDK provider.

Every request goes to FakePlatinum through httpx.MockTransport. The fake keeps
a per-sandbox file map and interprets the handful of guest commands the
provider and the SDK issue (mkdir, the path helper, tar, rm), so persist and
hydrate move real tar archives. Skipped when openai-agents is not installed.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import shlex
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

pytest.importorskip("agents.sandbox")

from agents.sandbox import Manifest  # noqa: E402
from agents.sandbox.errors import (  # noqa: E402
    ExecTimeoutError,
    ExecTransportError,
    ExposedPortUnavailableError,
    WorkspaceArchiveWriteError,
    WorkspaceReadNotFoundError,
)
from agents.sandbox.session.runtime_helpers import RESOLVE_WORKSPACE_PATH_HELPER  # noqa: E402
from agents.sandbox.snapshot import LocalSnapshotSpec  # noqa: E402

import platinum.openai_agents as pao  # noqa: E402
from platinum import ForbiddenError, PlatinumError  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402
from platinum.openai_agents import (  # noqa: E402
    PlatinumSandboxClient,
    PlatinumSandboxClientOptions,
    PlatinumSandboxSessionState,
    PlatinumSandboxTimeouts,
)

HELPER = str(RESOLVE_WORKSPACE_PATH_HELPER.install_path)


def run(coro: Any) -> Any:
    return asyncio.run(coro)


class FakePlatinum:
    """A small in-memory Platinum control plane plus guest."""

    def __init__(self) -> None:
        self.sandboxes: dict[str, dict[str, Any]] = {}
        self.fs: dict[str, dict[str, bytes]] = {}
        self.helpers: dict[str, bool] = {}
        self.procs: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, dict[str, list[str]], Any]] = []
        self.execs: list[list[str]] = []
        self.exec_hook: Optional[Callable[[list[str], int], Optional[dict[str, Any]]]] = None
        self.create_status = 201
        self.create_state = "running"
        self.name_taken: set[str] = set()
        self._n = 0

    # ── helpers ──
    def _next(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}{self._n:04d}"

    def client(self) -> AsyncPlatinum:
        return AsyncPlatinum(token="tok", api_url="http://pt.test", transport=httpx.MockTransport(self.handler))

    def calls(self, method: str, suffix: str = "") -> list[tuple[str, str, dict[str, list[str]], Any]]:
        return [r for r in self.requests if r[0] == method and r[1].endswith(suffix)]

    @staticmethod
    def _json(status: int, body: Any, headers: Optional[dict[str, str]] = None) -> httpx.Response:
        return httpx.Response(status, json=body, headers=headers)

    @staticmethod
    def _err(status: int, code: str, message: str = "") -> httpx.Response:
        return httpx.Response(status, json={"code": code, "error": message or code})

    # ── guest command interpreter ──
    @staticmethod
    def unwrap(argv: list[str]) -> list[str]:
        while True:
            if argv[:3] == ["sh", "-c", pao._CD_AND_EXEC] and argv[3:4] == ["sh"]:
                argv = argv[5:]
            elif argv[:3] == ["sh", "-c", pao._EXEC_WITH_NULL_STDIN] and argv[3:4] == ["sh"]:
                argv = argv[4:]
            elif argv[:3] == ["sh", "-c", pao._SWITCH_USER] and argv[3:4] == ["sh"]:
                argv = argv[5:]
            else:
                return argv

    def run_command(self, sid: str, argv: list[str], timeout_ms: int) -> dict[str, Any]:
        files = self.fs[sid]
        argv = self.unwrap(argv)
        self.execs.append(argv)
        if self.exec_hook is not None:
            hooked = self.exec_hook(argv, timeout_ms)
            if hooked is not None:
                return hooked
        ok = {"ok": True, "exit_code": 0, "stdout": "", "stderr": ""}
        if argv[0] == HELPER:
            return {**ok, "stdout": argv[2] + "\n"}
        if argv == ["test", "-x", HELPER]:
            return {**ok, "exit_code": 0 if self.helpers.get(sid) else 1}
        if argv[:2] == ["sh", "-c"] and "OPENAI_AGENTS_HELPER" in argv[2]:
            self.helpers[sid] = True
            return ok
        if argv[0] == "sleep":
            if float(argv[1]) * 1000 > timeout_ms:
                return {"ok": False, "exit_code": -1, "error": "timeout", "timed_out": True}
            return ok
        if argv[:2] == ["rm", "-rf"] or argv[:2] == ["rm", "-f"]:
            target = argv[-1]
            for path in [p for p in files if p == target or p.startswith(target.rstrip("/") + "/")]:
                del files[path]
            return ok
        if argv[0] in ("mkdir", "test", "ls"):
            return ok
        if argv[:2] == ["sh", "-c"] and "cat \"$2\"/part-*" in argv[2]:
            out, parts_dir = argv[4], argv[5]
            parts = sorted(p for p in files if p.startswith(parts_dir + "/part-"))
            files[out] = b"".join(files[p] for p in parts)
            return ok
        if argv[:2] in (["sh", "-c"], ["sh", "-lc"]) and len(argv) == 3:
            return self.run_script(sid, argv[2])
        return ok

    def run_script(self, sid: str, script: str) -> dict[str, Any]:
        files = self.fs[sid]
        ok = {"ok": True, "exit_code": 0, "stdout": "", "stderr": ""}
        tokens = shlex.split(script)
        if tokens[:1] == ["tar"] and "-cf" in tokens:
            root = tokens[tokens.index("-C") + 1]
            dest = tokens[tokens.index("-cf") + 1]
            excludes = {t.split("=", 1)[1] for t in tokens if t.startswith("--exclude=")}
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w") as tar:
                for path, data in sorted(files.items()):
                    if not path.startswith(root.rstrip("/") + "/"):
                        continue
                    name = "./" + path[len(root.rstrip("/")) + 1 :]
                    if any(name == e or name.startswith(e + "/") for e in excludes):
                        continue
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    tar.addfile(info, io.BytesIO(data))
            files[dest] = buf.getvalue()
            return ok
        if "tar" in tokens and "-xf" in tokens:
            root = tokens[tokens.index("-C") + 1]
            src = tokens[tokens.index("-xf") + 1]
            with tarfile.open(fileobj=io.BytesIO(files[src])) as tar:
                for member in tar.getmembers():
                    if member.isfile():
                        extracted = tar.extractfile(member)
                        assert extracted is not None
                        files[root.rstrip("/") + "/" + member.name.removeprefix("./")] = extracted.read()
            return ok
        if tokens[:1] == ["echo"]:
            return {**ok, "stdout": " ".join(tokens[1:]) + "\n"}
        if tokens[:1] == ["exit"]:
            return {**ok, "exit_code": int(tokens[1])}
        return ok

    # ── processes ──
    def start_process(self, sid: str, body: dict[str, Any]) -> dict[str, Any]:
        handle = self._next("p_")
        argv = self.unwrap(list(body["cmd"]))
        script = " ".join(argv)
        proc: dict[str, Any] = {
            "handle": handle, "sid": sid, "cmd": body["cmd"], "pty": bool(body.get("pty")),
            "cwd": body.get("cwd"), "timeout_ms": body.get("timeout_ms", 0),
            "stdout": bytearray(), "stderr": bytearray(), "running": False, "exit_code": 0,
            "timed_out": False, "kind": "done",
        }
        if "READ_LINE_THEN_EXIT" in script:
            proc.update(running=True, kind="reader")
        elif "RUN_FOREVER" in script:
            proc.update(running=True, kind="forever")
        elif "GUEST_TIMEOUT" in script:
            proc.update(exit_code=137, timed_out=True)
        else:
            r = self.run_command(sid, list(body["cmd"]), 86_400_000)
            proc["stdout"] += (r.get("stdout") or "").encode()
            proc["stderr"] += (r.get("stderr") or "").encode()
            proc["exit_code"] = r.get("exit_code", 0)
        self.procs[handle] = proc
        return self.record(proc)

    @staticmethod
    def record(proc: dict[str, Any]) -> dict[str, Any]:
        return {"handle": proc["handle"], "pid": 7, "cmd": proc["cmd"], "running": proc["running"],
                "exit_code": 0 if proc["running"] else proc["exit_code"], "pty": proc["pty"],
                "timed_out": proc["timed_out"], "started_at": 1, "exited_at": 0 if proc["running"] else 2,
                "stdout_len": len(proc["stdout"]), "stderr_len": len(proc["stderr"])}

    def stream_body(self, proc: dict[str, Any]) -> Any:
        frames = []
        for kind in ("stdout", "stderr"):
            if proc[kind]:
                payload = {"data": base64.b64encode(bytes(proc[kind])).decode(), "encoding": "base64",
                           "offset": len(proc[kind])}
                frames.append(f"event: {kind}\ndata: {json.dumps(payload)}\n\n")
        frames.append("event: exit\ndata: " + json.dumps(
            {"exit_code": proc["exit_code"], "timed_out": proc["timed_out"]}) + "\n\n")
        return "".join(frames).encode()

    # ── HTTP ──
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
            return self.create(body, query)
        sid = rest[0]
        sbx = self.sandboxes.get(sid)
        if sbx is None or sbx["state"] == "deleted":
            return self._err(404, "sandbox_not_found", "sandbox not found")
        op = rest[1] if len(rest) > 1 else ""
        if not op:
            if request.method == "DELETE":
                sbx["state"] = "deleted"
                return self._json(200, {"ok": True})
            return self._json(200, {"id": sid, "state": sbx["state"], "name": sbx["name"]})
        if op == "stop":
            sbx["state"] = "stopped"
            return self._json(200, {"id": sid, "state": "stopped", "memory_saved": True})
        if op == "start":
            sbx["state"] = "running"
            return self._json(200, {"id": sid, "state": "running", "restore": "memory", "ram_restored": True})
        if op == "env":
            sbx["env"].update(body["env"])
            return self._json(200, {"applies": "next_exec", "keys": sorted(body["env"])})
        if op == "expose":
            token = None if body.get("public") else "tok123"
            url_s = f"https://{body['port']}-{sid.lower()}.sbx.test/" + (f"?t={token}" if token else "")
            return self._json(200, {"port": body["port"], "url": url_s, "token": token})
        if sbx["state"] != "running":
            return self._err(409, "sandbox_not_running", "sandbox not running")
        if op == "exec":
            result = self.run_command(sid, list(body["cmd"]), body["timeout_ms"])
            return self._json(200, {"result": result, "error": None if result.get("ok") else result.get("error")})
        if op == "files":
            return self.files(request, sid, query)
        if op == "processes":
            return await self.processes(request, sid, rest[2:], query, body)
        raise AssertionError(f"unhandled route {request.method} {url.path}")

    def create(self, body: dict[str, Any], query: dict[str, list[str]]) -> httpx.Response:
        if body.get("name") in self.name_taken:
            return self._err(409, "name_taken", "name in use")
        sid = self._next("sbx_t")
        self.sandboxes[sid] = {"state": self.create_state, "name": body.get("name"), "env": dict(body.get("env") or {}),
                               "body": body, "query": query}
        self.fs[sid] = {}
        if self.create_status != 201:
            return self._json(self.create_status, {"id": sid, "state": self.create_state, "name": body.get("name")})
        return self._json(201, {"id": sid, "state": self.create_state, "name": body.get("name")})

    def files(self, request: httpx.Request, sid: str, query: dict[str, list[str]]) -> httpx.Response:
        path = query["path"][0]
        files = self.fs[sid]
        if request.method == "PUT":
            files[path] = request.content
            return self._json(200, {"ok": True, "size": len(request.content), "mode": "0644"})
        if path not in files:
            return self._err(404, "path_not_found", f"open {path}: no such file or directory")
        data = files[path]
        if "offset" in query or "limit" in query:
            offset = int(query.get("offset", ["0"])[0])
            limit = int(query["limit"][0])
            chunk = data[offset : offset + limit]
            eof = offset + len(chunk) >= len(data)
            return httpx.Response(200, content=chunk, headers={"x-pt-eof": "true" if eof else "false"})
        return httpx.Response(200, content=data)

    async def processes(self, request: httpx.Request, sid: str, rest: list[str],
                        query: dict[str, list[str]], body: Any) -> httpx.Response:
        if not rest and request.method == "POST":
            return self._json(201, self.start_process(sid, body))
        proc = self.procs.get(rest[0]) if rest else None
        if proc is None:
            return self._err(404, "process_not_found")
        sub = rest[1] if len(rest) > 1 else ""
        if sub == "" and request.method == "DELETE":
            proc.update(running=False, exit_code=137)
            return self._json(200, {"ok": True})
        if sub == "":
            if proc["running"] and "wait_ms" in query:
                await asyncio.sleep(min(int(query["wait_ms"][0]), 200) / 1000)
            return self._json(200, self.record(proc))
        if sub == "stream":
            return httpx.Response(200, content=self.stream_body(proc), headers={"content-type": "text/event-stream"})
        if sub == "logs":
            so = int(query.get("stdout_offset", ["0"])[0])
            eo = int(query.get("stderr_offset", ["0"])[0])
            limit = int(query.get("limit", [str(64 * 1024)])[0])
            out = bytes(proc["stdout"][so : so + limit])
            err = bytes(proc["stderr"][eo : eo + limit])
            return self._json(200, {
                "handle": proc["handle"], "encoding": "base64",
                "stdout": base64.b64encode(out).decode(), "stderr": base64.b64encode(err).decode(),
                "stdout_offset": so + len(out), "stderr_offset": eo + len(err),
                "stdout_dropped": 0, "stderr_dropped": 0, "running": proc["running"],
                "drained": not proc["running"], "exit_code": 0 if proc["running"] else proc["exit_code"],
                "timed_out": proc["timed_out"]})
        if sub == "stdin":
            data = body.get("data", "")
            if body.get("encoding") == "base64":
                data = base64.b64decode(data).decode()
            if proc["kind"] == "reader" and "\n" in data:
                line = data.split("\n", 1)[0]
                proc["stdout"] += f"{line}\r\ngot:{line}\r\n".encode()
                proc.update(running=False, exit_code=0)
            return self._json(200, {"written": len(data)})
        raise AssertionError(f"unhandled process route {sub}")


def make(fake: FakePlatinum) -> PlatinumSandboxClient:
    return PlatinumSandboxClient(client=fake.client())


async def started(client: PlatinumSandboxClient, **options: Any) -> Any:
    session = await client.create(options=PlatinumSandboxClientOptions(**options))
    await session.start()
    return session


# ── create / exec / delete ────────────────────────────────────────────────


def test_create_maps_options_and_starts_workspace() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        manifest = Manifest(environment={"value": {"FROM_MANIFEST": "m", "SHARED": "manifest-wins"}})
        session = await client.create(
            manifest=manifest,
            options=PlatinumSandboxClientOptions(
                cpu=1, ram_mb=1024, name="oai-agents-unit", template="pt-base",
                env={"BASE": "b", "SHARED": "base"}, exposed_ports=(8000,),
            ),
        )
        await session.start()
        sid = session.state.sandbox_id
        sbx = fake.sandboxes[sid]
        assert sbx["body"]["cpu"] == 1 and sbx["body"]["ram_mb"] == 1024
        assert sbx["body"]["name"] == "oai-agents-unit" and sbx["body"]["template"] == "pt-base"
        assert sbx["body"]["env"] == {"BASE": "b", "SHARED": "manifest-wins", "FROM_MANIFEST": "m"}
        assert sbx["body"]["expose"] == [{"port": 8000}]
        assert sbx["body"]["metadata"]["openai_agents_session_id"] == session.state.session_id.hex
        assert sbx["query"]["wait_for_state"] == ["running"]
        # The first start skips a state read: the create already waited for running.
        assert not [r for r in fake.calls("GET") if r[1] == f"/v1/sandboxes/{sid}"]
        assert ["mkdir", "-p", "--", "/workspace"] in fake.execs
        assert fake.helpers[sid] is True
        assert session.state.base_env == {"BASE": "b", "SHARED": "base"}
        await client.close()

    run(go())


def test_exec_runs_in_workspace_root_and_maps_exit_codes() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        result = await session.exec("echo hello", timeout=30)
        assert result.stdout == b"hello\n" and result.exit_code == 0
        body = fake.calls("POST", "/exec")[-1][3]
        assert body["cmd"][:5] == ["sh", "-c", pao._CD_AND_EXEC, "sh", "/workspace"]
        assert body["cmd"][5:] == ["sh", "-lc", "echo hello"]
        assert body["timeout_ms"] == 30_000

        failed = await session.exec("exit 7", timeout=5)
        assert failed.exit_code == 7
        assert fake.calls("POST", "/exec")[-1][3]["timeout_ms"] == 5000

        fake.exec_hook = lambda argv, _t: (
            {"ok": False, "exit_code": 127, "error": "exec: nope: not found"} if argv[:1] == ["nope"] else None)
        missing = await session.exec("nope", shell=False, timeout=5)
        assert missing.exit_code == 127 and b"not found" in missing.stderr
        await client.close()

    run(go())


def test_user_switch_uses_runuser_shim() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        await session.exec("id", user="alice", timeout=5)
        cmd = fake.calls("POST", "/exec")[-1][3]["cmd"]
        shim = cmd[5:]
        assert shim[:5] == ["sh", "-c", pao._SWITCH_USER, "sh", "alice"]
        assert "runuser" in pao._SWITCH_USER and "sudo" in pao._SWITCH_USER
        assert shim[5:] == ["sh", "-lc", "id"]
        await client.close()

    run(go())


def test_exec_timeouts_map_to_exec_timeout_error() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        with pytest.raises(ExecTimeoutError) as guest:
            await session.exec("sleep", "5", shell=False, timeout=1)
        assert guest.value.timeout_s == 1

        fake.exec_hook = lambda argv, _t: None
        original = fake.handler

        async def budget_exhausted(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/exec"):
                return httpx.Response(504, json={"code": "exec_timeout", "error": "exec timed out"})
            return await original(request)

        session._inner._sandbox._c._http._transport = httpx.MockTransport(budget_exhausted)
        with pytest.raises(ExecTimeoutError):
            await session.exec("true", timeout=2)
        await client.close()

    run(go())


def test_exec_refusal_is_a_transport_error() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        fake.sandboxes[session.state.sandbox_id]["state"] = "stopped"
        with pytest.raises(ExecTransportError) as refused:
            await session.exec("true", timeout=5)
        assert refused.value.retryable is False
        assert refused.value.context["code"] == "sandbox_not_running"
        await client.close()

    run(go())


def test_long_and_unbounded_exec_run_as_managed_processes() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        before = len(fake.calls("POST", "/exec"))
        result = await session.exec("echo long", timeout=600)
        assert result.stdout == b"long\n" and result.exit_code == 0
        start = fake.calls("POST", "/processes")[-1][3]
        assert start["cwd"] == "/workspace" and start["timeout_ms"] == 600_000
        assert start["cmd"][:4] == ["sh", "-c", pao._EXEC_WITH_NULL_STDIN, "sh"]

        unbounded = await session.exec("echo forever-ok")  # timeout=None
        assert unbounded.stdout == b"forever-ok\n"
        assert fake.calls("POST", "/processes")[-1][3]["timeout_ms"] == 24 * 3600 * 1000
        assert len(fake.calls("POST", "/exec")) == before  # neither went through /exec

        # The SDK's path helper runs without a timeout but stays on /exec.
        await session.exec(HELPER, "/workspace", "/workspace/x", "0", shell=False)
        assert fake.calls("POST", "/exec")[-1][3]["cmd"][5] == HELPER

        with pytest.raises(ExecTimeoutError):
            await session.exec("GUEST_TIMEOUT", timeout=300)
        await client.close()

    run(go())


def test_managed_exec_client_deadline_kills_the_process(monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakePlatinum()
    monkeypatch.setattr(pao, "_MANAGED_EXEC_GRACE_S", 0.05)

    original_stream = fake.stream_body

    def never_ending(proc: dict[str, Any]) -> Any:
        if proc["kind"] != "forever":
            return original_stream(proc)

        async def body() -> Any:
            await asyncio.sleep(5)
            yield b""

        return body()

    fake.stream_body = never_ending  # type: ignore[method-assign]

    async def go() -> None:
        client = make(fake)
        session = await started(client, timeouts=PlatinumSandboxTimeouts(exec_sync_max_s=0.1))
        with pytest.raises(ExecTimeoutError) as deadline:
            await session.exec("RUN_FOREVER", timeout=0.2)
        assert deadline.value.context["reason"] == "client_deadline"
        (forever,) = [h for h, p in fake.procs.items() if p["kind"] == "forever"]
        assert fake.calls("DELETE", forever)  # the process was killed
        await client.close()

    run(go())


def test_shutdown_deletes_and_client_delete_is_idempotent() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        sid = session.state.sandbox_id
        await session.aclose()
        assert fake.sandboxes[sid]["state"] == "deleted"
        await client.delete(session)
        assert len([r for r in fake.calls("DELETE") if r[1] == f"/v1/sandboxes/{sid}"]) == 1
        await client.close()

    run(go())


def test_client_delete_raises_when_platinum_refuses() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        original = fake.handler

        async def refuse_delete(request: httpx.Request) -> httpx.Response:
            if request.method == "DELETE" and request.url.path.count("/") == 3:
                return httpx.Response(403, json={"code": "forbidden", "error": "no"})
            return await original(request)

        session._inner._sandbox._c._http._transport = httpx.MockTransport(refuse_delete)
        await session.aclose()  # shutdown only logs
        with pytest.raises(ForbiddenError, match="forbidden"):
            await client.delete(session)
        await client.close()

    run(go())


# ── files ─────────────────────────────────────────────────────────────────


def test_read_write_and_bounded_read() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        sid = session.state.sandbox_id
        payload = bytes(range(256)) * 4
        await session.write(Path("data/blob.bin"), io.BytesIO(payload))
        assert fake.fs[sid]["/workspace/data/blob.bin"] == payload
        assert (await session.read(Path("data/blob.bin"))).read() == payload
        assert await session.read_bounded(Path("data/blob.bin"), max_bytes=10) == payload[:10]
        ranged = fake.calls("GET", "/files")[-1][2]
        assert ranged["offset"] == ["0"] and ranged["limit"] == ["10"]
        with pytest.raises(WorkspaceReadNotFoundError):
            await session.read(Path("missing.txt"))
        await client.close()

    run(go())


def test_large_payloads_move_in_parts(monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakePlatinum()
    monkeypatch.setattr(pao, "_MAX_UPLOAD_PART_BYTES", 100)
    monkeypatch.setattr(pao, "_MAX_RANGE_READ_BYTES", 64)

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        sid = session.state.sandbox_id
        payload = bytes(i % 251 for i in range(450))
        await session.write(Path("big.bin"), io.BytesIO(payload))
        assert fake.fs[sid]["/workspace/big.bin"] == payload
        assert not [p for p in fake.fs[sid] if "/part-" in p]  # parts cleaned up
        assert len([r for r in fake.calls("PUT", "/files")]) == 5

        original = fake.files

        def too_large_for_one_read(request: httpx.Request, sbx: str, query: dict[str, list[str]]) -> httpx.Response:
            if request.method == "GET" and "limit" not in query:
                return httpx.Response(413, json={"code": "file_too_large", "error": "too large"})
            return original(request, sbx, query)

        fake.files = too_large_for_one_read  # type: ignore[method-assign]
        assert (await session.read(Path("big.bin"))).read() == payload
        await client.close()

    run(go())


# ── persist / hydrate / resume ────────────────────────────────────────────


def test_persist_and_hydrate_round_trip_through_tar() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        source = await started(client)
        await source.write(Path("notes/a.txt"), io.BytesIO(b"alpha"))
        await source.write(Path("b.txt"), io.BytesIO(b"beta"))
        archive = (await source.persist_workspace()).read()
        with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
            assert sorted(tar.getnames()) == ["./b.txt", "./notes/a.txt"]
        tar_cmd = [argv for argv in fake.execs if argv[:2] == ["sh", "-c"] and argv[2].startswith("tar ")][-1]
        assert "-C /workspace -cf /tmp/openai-agents-persist-" in tar_cmd[2]
        assert not [p for p in fake.fs[source.state.sandbox_id] if p.startswith("/tmp/openai-agents-persist")]

        target = await started(client)
        await target.hydrate_workspace(io.BytesIO(archive))
        files = fake.fs[target.state.sandbox_id]
        assert files["/workspace/notes/a.txt"] == b"alpha" and files["/workspace/b.txt"] == b"beta"
        assert not [p for p in files if p.startswith("/tmp/openai-agents-hydrate")]

        unsafe = io.BytesIO()
        with tarfile.open(fileobj=unsafe, mode="w") as tar:
            info = tarfile.TarInfo("../escape.txt")
            info.size = 1
            tar.addfile(info, io.BytesIO(b"x"))
        with pytest.raises(WorkspaceArchiveWriteError):
            await target.hydrate_workspace(io.BytesIO(unsafe.getvalue()))
        await client.close()

    run(go())


def test_resume_of_a_deleted_sandbox_hydrates_a_replacement(tmp_path: Path) -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await client.create(
            snapshot=LocalSnapshotSpec(base_path=tmp_path),
            options=PlatinumSandboxClientOptions(name="oai-agents-snap"),
        )
        await session.start()
        await session.write(Path("keep.txt"), io.BytesIO(b"persisted"))
        old_id = session.state.sandbox_id
        await session.aclose()  # persists the workspace tar locally, then deletes the sandbox
        assert fake.sandboxes[old_id]["state"] == "deleted"

        payload = client.serialize_session_state(session.state)
        assert "tok" not in json.dumps(payload)
        state = client.deserialize_session_state(payload)
        assert isinstance(state, PlatinumSandboxSessionState)

        fake.name_taken.add("oai-agents-snap")  # the replacement retries with a suffix
        resumed = await client.resume(state)
        await resumed.start()
        new_id = resumed.state.sandbox_id
        assert new_id != old_id and resumed.state.sandbox_name.startswith("oai-agents-snap-")
        assert fake.fs[new_id]["/workspace/keep.txt"] == b"persisted"
        await resumed.aclose()
        await client.close()

    run(go())


def test_pause_on_exit_stops_and_resume_starts_the_same_sandbox() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client, pause_on_exit=True, env={"K": "v1"})
        sid = session.state.sandbox_id
        await session.write(Path("state.txt"), io.BytesIO(b"kept"))
        await session.aclose()
        assert fake.sandboxes[sid]["state"] == "stopped"
        assert not fake.calls("DELETE")

        state = client.deserialize_session_state(client.serialize_session_state(session.state))
        assert isinstance(state, PlatinumSandboxSessionState)
        state.base_env["K"] = "v2"  # a rotated value is pushed on resume
        resumed = await client.resume(state)
        assert fake.sandboxes[sid]["env"]["K"] == "v2"
        await resumed.start()
        assert resumed.state.sandbox_id == sid
        assert fake.calls("POST", f"{sid}/start")
        assert resumed._inner.last_restore == "memory"
        assert (await resumed.read(Path("state.txt"))).read() == b"kept"
        # Preserved workspace: no tar was extracted into it.
        assert not [a for a in fake.execs if a[:2] == ["sh", "-c"] and "-xf" in a[2]]
        await client.close()

    run(go())


def test_resume_of_a_failed_sandbox_creates_a_new_one() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        old = session.state.sandbox_id
        fake.sandboxes[old]["state"] = "failed-start"
        resumed = await client.resume(session.state)
        await resumed.start()
        assert resumed.state.sandbox_id != old
        assert resumed.state.workspace_root_ready is True
        await client.close()

    run(go())


def test_secrets_are_attached_at_create_and_kept_on_replacement() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client, secrets=["anthropic", "search-api"])
        old = session.state.sandbox_id
        assert fake.sandboxes[old]["body"]["secrets"] == ["anthropic", "search-api"]
        assert session.state.secrets == ["anthropic", "search-api"]
        restored = client.deserialize_session_state(session.state.model_dump(mode="json"))
        assert restored.secrets == ["anthropic", "search-api"], "the names survive serialization (no values: there are none)"
        fake.sandboxes[old]["state"] = "failed-start"
        resumed = await client.resume(restored)
        await resumed.start()
        assert resumed.state.sandbox_id != old
        assert fake.sandboxes[resumed.state.sandbox_id]["body"]["secrets"] == ["anthropic", "search-api"]
        plain = await started(client)
        assert "secrets" not in fake.sandboxes[plain.state.sandbox_id]["body"], "no secrets: the field is left out"
        await client.close()

    run(go())


def test_uploads_shrink_their_parts_to_the_cap_a_413_states() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        inner = session._inner if hasattr(session, "_inner") else session
        writes: list[tuple[str, int]] = []

        # The upload sends each part as one request (files._put_once): files.write() would split it itself.
        async def capped_write(path: str, data: bytes, *_: Any, **__: Any) -> None:
            if len(data) > 1000:
                raise pao.PlatinumError(413, {"code": "payload_too_large", "max_bytes": 1000}, "too large", "payload_too_large")
            writes.append((path, len(data)))

        inner._sandbox.files._put_once = capped_write  # type: ignore[method-assign]
        ran: list[list[str]] = []

        async def fake_run(argv: list[str], *, timeout: Any, cwd: Any) -> Any:
            ran.append(argv)
            return pao.ExecResult(stdout=b"", stderr=b"", exit_code=0)

        inner._run = fake_run  # type: ignore[method-assign]
        await inner._upload("/workspace/big.bin", b"x" * 2500)
        parts = [n for p, n in writes if "/part-" in p]
        assert parts == [1000, 1000, 500], writes
        assert any(a[:2] == ["sh", "-c"] and a[-2] == "/workspace/big.bin" for a in ran), "the parts are joined in the guest"
        await client.close()

    run(go())


def test_failed_create_wait_deletes_the_orphan() -> None:
    fake = FakePlatinum()
    fake.create_status = 202
    fake.create_state = "failed-start"

    async def go() -> None:
        client = make(fake)
        with pytest.raises(PlatinumError, match="failed-start"):
            await client.create(options=PlatinumSandboxClientOptions())
        (sid,) = fake.sandboxes
        assert fake.sandboxes[sid]["state"] == "deleted"
        await client.close()

    run(go())


# ── PTY ───────────────────────────────────────────────────────────────────


def test_pty_session_takes_stdin_and_reports_exit() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        update = await session.pty_exec_start("READ_LINE_THEN_EXIT", tty=True, yield_time_s=0.3)
        assert update.process_id is not None and update.exit_code is None
        start = fake.calls("POST", "/processes")[-1][3]
        assert start["pty"] is True and start["cwd"] == "/workspace"
        assert start["cmd"] == ["sh", "-lc", "READ_LINE_THEN_EXIT"]

        done = await session.pty_write_stdin(session_id=update.process_id, chars="abc\n", yield_time_s=1)
        assert done.exit_code == 0 and done.process_id is None
        assert b"got:abc" in done.output
        await client.close()

    run(go())


def test_non_tty_exec_command_finishes_and_closes_stdin() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client)
        update = await session.pty_exec_start("echo quick", tty=False, yield_time_s=2)
        assert update.exit_code == 0 and update.process_id is None
        assert update.output == b"quick\n"
        start = fake.calls("POST", "/processes")[-1][3]
        assert "pty" not in start
        assert start["cmd"][:4] == ["sh", "-c", pao._EXEC_WITH_NULL_STDIN, "sh"]
        # One long-poll then one read: no initial empty read.
        logs_reads = fake.calls("GET", "/logs")
        assert len(logs_reads) == 1

        running = await session.pty_exec_start("RUN_FOREVER", tty=False, yield_time_s=0.3)
        assert running.process_id is not None
        with pytest.raises(RuntimeError, match="stdin is not available"):
            await session.pty_write_stdin(session_id=running.process_id, chars="x")
        await session.pty_terminate_all()
        assert fake.procs[list(fake.procs)[-1]]["running"] is False
        await client.close()

    run(go())


# ── exposed ports ─────────────────────────────────────────────────────────


def test_exposed_port_carries_the_preview_token() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        session = await started(client, exposed_ports=(8000,))
        endpoint = await session.resolve_exposed_port(8000)
        assert endpoint.tls and endpoint.port == 443 and endpoint.query == "t=tok123"
        assert endpoint.host.startswith("8000-")
        assert endpoint.url_for("http").endswith("/?t=tok123")
        with pytest.raises(ExposedPortUnavailableError):
            await session.resolve_exposed_port(9000)

        public = await started(client, exposed_ports=(3000,), expose_public=True)
        assert (await public.resolve_exposed_port(3000)).query == ""
        assert fake.sandboxes[public.state.sandbox_id]["body"]["expose"] == [{"port": 3000, "public": True}]
        await client.close()

    run(go())


def test_option_validation() -> None:
    fake = FakePlatinum()

    async def go() -> None:
        client = make(fake)
        with pytest.raises(ValueError):
            await client.create(options=PlatinumSandboxClientOptions(exposed_ports=tuple(range(1, 10))))
        assert not fake.sandboxes
        session = await client.create(options=None)  # every option has a default
        assert session.state.sandbox_name.startswith("openai-agents-")
        await client.close()

    run(go())


def test_importing_platinum_does_not_import_openai_agents() -> None:
    code = "import sys, platinum; sys.exit(1 if 'agents' in sys.modules else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
