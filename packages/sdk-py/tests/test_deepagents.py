"""Offline tests for platinum.deepagents, the LangChain Deep Agents backend.

Every request goes to FakePlatinum through httpx.MockTransport. Its "guest" is
this machine: exec and managed processes run the command the backend sends as
a local subprocess, and the filesystem API reads and writes real files. Tests
only touch paths under pytest's tmp_path, so Deep Agents' own file operations
(its python3 scripts for ls, read, edit, grep, glob) run unmodified through the
backend. Skipped when deepagents is not installed.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

pytest.importorskip("deepagents.backends.sandbox")

from langchain_core.language_models.fake_chat_models import GenericFakeChatModel  # noqa: E402
from langchain_core.messages import AIMessage, ToolMessage  # noqa: E402

import platinum.deepagents as pda  # noqa: E402
from platinum import NotFoundError, Platinum, PlatinumError  # noqa: E402
from platinum.deepagents import PlatinumSandbox  # noqa: E402


class FakePlatinum:
    """A small in-memory control plane whose guest is the local machine."""

    def __init__(self) -> None:
        self.sandboxes: dict[str, dict[str, Any]] = {}
        self.procs: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, dict[str, list[str]], Any]] = []
        #: (argv, timeout_ms) -> a guest result dict to answer instead of running argv.
        self.exec_hook: Optional[Callable[[list[str], int], Optional[dict[str, Any]]]] = None
        #: (method, path) -> a response to answer instead of touching the file.
        self.files_hook: Optional[Callable[[str, str], Optional[httpx.Response]]] = None
        self.max_read_bytes = 256 * 1024 * 1024
        #: The guest's per-stream ring of a managed process: a stream longer than
        #: this reaches the client as its last ring_bytes, the rest `dropped`.
        self.ring_bytes: Optional[int] = None
        self.max_write_bytes = 128 * 1024 * 1024
        self.put_sizes: list[int] = []
        self.create_state = "running"
        self._n = 0

    def _next(self, prefix: str) -> str:
        self._n += 1
        return f"{prefix}{self._n:04d}"

    def client(self) -> Platinum:
        return Platinum(token="tok", api_url="http://pt.test", transport=httpx.MockTransport(self.handler), retries=0)

    def add(self, state: str = "running") -> str:
        sid = self._next("sbx_")
        self.sandboxes[sid] = {"state": state, "name": None}
        return sid

    def calls(self, method: str, suffix: str = "") -> list[tuple[str, str, dict[str, list[str]], Any]]:
        return [r for r in self.requests if r[0] == method and r[1].endswith(suffix)]

    @staticmethod
    def _err(status: int, code: str, message: str = "") -> httpx.Response:
        return httpx.Response(status, json={"code": code, "error": message or code})

    # ── guest ──
    @staticmethod
    def run_local(argv: list[str], timeout_ms: Optional[int]) -> dict[str, Any]:
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            out, err = proc.communicate(timeout=timeout_ms / 1000 if timeout_ms else None)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)  # the whole group, as the guest does
            out, err = proc.communicate()
            return {"ok": False, "stdout": out.decode(), "stderr": err.decode(), "exit_code": -1,
                    "error": "timeout", "timed_out": True}
        result: dict[str, Any] = {"ok": True, "exit_code": proc.returncode}
        if out:
            result["stdout"] = out.decode()
        if err:
            result["stderr"] = err.decode()
        return result

    def handler(self, request: httpx.Request) -> httpx.Response:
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
            sid = self.add(self.create_state)
            self.sandboxes[sid]["name"] = body.get("name")
            return httpx.Response(201, json={"id": sid, "state": self.create_state, "name": body.get("name")})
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
        if sbx["state"] != "running":
            return self._err(409, "sandbox_not_running", f"sandbox is {sbx['state']}")
        if op == "exec":
            hooked = self.exec_hook(body["cmd"], body["timeout_ms"]) if self.exec_hook else None
            result = hooked if hooked is not None else self.run_local(body["cmd"], body["timeout_ms"])
            if "http_status" in result:
                return self._err(result["http_status"], result["code"])
            return httpx.Response(200, json={"result": result, "error": None if result.get("ok") else result.get("error")})
        if op == "processes":
            return self.processes(request, rest[2:], body)
        if op == "files":
            return self.files(request, query)
        raise AssertionError(f"unhandled route {request.method} {url.path}")

    def processes(self, request: httpx.Request, rest: list[str], body: Any) -> httpx.Response:
        if not rest:
            hooked = self.exec_hook(body["cmd"], body.get("timeout_ms", 0)) if self.exec_hook else None
            result = hooked if hooked is not None else self.run_local(body["cmd"], body.get("timeout_ms"))
            handle = self._next("proc_")
            self.procs[handle] = {"body": body, "result": result, "killed": False}
            return httpx.Response(200, json={"handle": handle, "pid": 100, "pty": False})
        proc = self.procs[rest[0]]
        if request.method == "DELETE":
            proc["killed"] = True
            return httpx.Response(200, json={"ok": True})
        assert rest[1:] == ["stream"], rest
        result = proc["result"]
        if result.get("stream") is not None:  # a hook's raw SSE body
            return httpx.Response(200, text=result["stream"], headers={"content-type": "text/event-stream"})
        frames, offsets = [], {"stdout": 0, "stderr": 0}
        for name in ("stdout", "stderr"):
            data = (result.get(name) or "").encode()
            if data:
                offsets[name] = len(data)
                dropped = max(len(data) - self.ring_bytes, 0) if self.ring_bytes is not None else 0
                payload = {"data": base64.b64encode(data[dropped:]).decode(), "encoding": "base64",
                           "offset": len(data), "dropped": dropped}
                frames.append(f"event: {name}\ndata: {json.dumps(payload)}\n\n")
        exit_payload = {"exit_code": 137 if result.get("timed_out") else result.get("exit_code"),
                        "timed_out": bool(result.get("timed_out")),
                        "stdout_offset": offsets["stdout"], "stderr_offset": offsets["stderr"]}
        frames.append(f"event: exit\ndata: {json.dumps(exit_payload)}\n\n")
        return httpx.Response(200, text="".join(frames), headers={"content-type": "text/event-stream"})

    def files(self, request: httpx.Request, query: dict[str, list[str]]) -> httpx.Response:
        path = query["path"][0]
        hooked = self.files_hook(request.method, path) if self.files_hook else None
        if hooked is not None:
            return hooked
        if ".." in path.split("/"):
            return self._err(400, "bad_request", "path contains .. segment")
        target = Path(path)
        if request.method == "PUT":
            self.put_sizes.append(len(request.content))
            if len(request.content) > self.max_write_bytes:
                return httpx.Response(413, json={"code": "payload_too_large", "error": "file too large for a single write",
                                                 "max_bytes": self.max_write_bytes})
            if target.is_dir():
                return self._err(409, "not_a_file", f"cannot write {path}: it is a directory")
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
            except (FileExistsError, NotADirectoryError):
                return self._err(409, "not_a_directory", f"cannot write {path}: a component of the path is a regular file")
            target.write_bytes(request.content)
            return httpx.Response(200, json={"ok": True, "size": len(request.content), "mode": "0644"})
        assert request.method == "GET"
        # The real API answers a directory and a path through a file with a
        # bare 404 not_found, unlike PUT (409).
        if target.is_dir():
            return self._err(404, "not_found", "is a directory")
        try:
            data = target.read_bytes()
        except NotADirectoryError:
            return self._err(404, "not_found", f"open {path}: not a directory")
        except FileNotFoundError:
            return self._err(404, "path_not_found", f"open {path}: no such file or directory")
        if "offset" in query:
            offset, limit = int(query["offset"][0]), int(query["limit"][0])
            chunk = data[offset : offset + limit]
            eof = offset + len(chunk) >= len(data)
            return httpx.Response(200, content=chunk, headers={"x-pt-eof": "true" if eof else "false"})
        if len(data) > self.max_read_bytes:
            return self._err(413, "file_too_large", "file too large")
        return httpx.Response(200, content=data)


def backend_on(fake: FakePlatinum, **kwargs: Any) -> PlatinumSandbox:
    return PlatinumSandbox.connect(fake.add(), client=fake.client(), **kwargs)


def ran_commands(fake: FakePlatinum) -> list[str]:
    """The agent-level command of every exec and process start, unwrapped."""
    out = []
    for method, path, _q, body in fake.requests:
        if method == "POST" and (path.endswith("/exec") or path.endswith("/processes")):
            cmd = body["cmd"]
            if cmd[:3] in (["sh", "-c", pda._RUN_SCRIPT], ["sh", "-c", pda._MANAGED_SCRIPT]):
                out.append(cmd[-1])
    return out


def spools(fake: FakePlatinum) -> list[str]:
    """Every output spool directory a managed process was given."""
    return [body["cmd"][6] for method, path, _q, body in fake.requests
            if method == "POST" and path.endswith("/processes") and body["cmd"][2] == pda._MANAGED_SCRIPT]


# ── execute ──────────────────────────────────────────────────────────────


def test_execute_combines_output_and_keeps_the_exit_code() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    r = backend.execute("echo out; echo err >&2; exit 3", timeout=10)
    assert (r.output, r.exit_code, r.truncated) == ("out\nerr\n", 3, False)
    _m, _p, _q, body = fake.calls("POST", "/exec")[0]
    assert body["cmd"][:5] == ["sh", "-c", pda._RUN_SCRIPT, "sh", ""]
    assert body["timeout_ms"] == 10_000
    # bash, so bash syntax works
    assert backend.execute("[[ 1 -eq 1 ]] && echo bash", timeout=10).output == "bash\n"
    assert backend.execute("true", timeout=10).output == ""


def test_execute_without_a_timeout_runs_as_a_managed_process() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    r = backend.execute("echo hi; echo oops >&2; exit 2")
    assert (r.output, r.exit_code) == ("hi\noops\n", 2)
    assert not fake.calls("POST", "/exec")
    start = fake.calls("POST", "/processes")[0][3]
    assert start["timeout_ms"] == pda.DEFAULT_TIMEOUT * 1000
    # timeout=0: no deadline at all; a timeout over 80 s also takes this path.
    backend.execute("true", timeout=0)
    assert "timeout_ms" not in fake.calls("POST", "/processes")[1][3]
    backend.execute("true", timeout=81)
    assert fake.calls("POST", "/processes")[2][3]["timeout_ms"] == 81_000
    assert backend.execute("true", timeout=80).exit_code == 0
    assert len(fake.calls("POST", "/exec")) == 1


def test_execute_timeout_returns_124_with_partial_output() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    r = backend.execute("echo early; sleep 5; echo late", timeout=1)
    assert r.exit_code == pda.TIMEOUT_EXIT_CODE
    assert r.output.startswith("Command timed out after 1 seconds.")
    assert r.output.endswith("Output before the timeout:\nearly\n") and "late" not in r.output
    assert "pass a larger timeout" not in r.output  # the caller chose this timeout

    fake.exec_hook = lambda argv, ms: {"ok": False, "stdout": "partial\n", "exit_code": -1, "timed_out": True}
    r = backend.execute("sleep 999")  # default timeout, managed path: the guest deadline fired
    assert r.exit_code == 124 and "partial" in r.output and "pass a larger timeout" in r.output


def test_managed_process_client_deadline_kills_the_process(monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    # The stream only ever ends on the server's per-connection cap (`end`), so
    # the client deadline is what stops the wait.
    capped = 'event: stdout\ndata: {"data": "c3RpbGwgZ29pbmcK", "encoding": "base64", "offset": 12}\n\nevent: end\ndata: {}\n\n'
    fake.exec_hook = lambda argv, ms: {"stream": capped}
    monkeypatch.setattr(pda, "_PROCESS_GRACE_S", -200.0)
    r = backend.execute("sleep 999", timeout=100)
    assert r.exit_code == 124 and "still going" in r.output
    assert all(p["killed"] for p in fake.procs.values())


def test_output_over_the_limit_is_truncated() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake, max_output_bytes=50)
    r = backend.execute("printf 'x%.0s' $(seq 200)", timeout=10)
    assert r.truncated is True
    assert r.output == "x" * 50 + "\n\n... Output truncated at 50 bytes."
    r = backend.execute("printf 'y%.0s' $(seq 200)")  # managed path keeps only what it returns
    assert r.truncated is True and r.output == "y" * 50 + "\n\n... Output truncated at 50 bytes."


def test_output_the_guest_dropped_is_reported_first_and_survives_truncation() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake, max_output_bytes=200)
    # The process printed past the guest's 256 KiB ring before the stream attached.
    tail = base64.b64encode(b"z" * 1000).decode()
    dropped = (f'event: stdout\ndata: {{"data": "{tail}", "encoding": "base64", "offset": 263144, "dropped": 262144}}\n\n'
               'event: exit\ndata: {"exit_code": 0, "stdout_offset": 263144, "stderr_offset": 0}\n\n')
    fake.exec_hook = lambda argv, ms: {"stream": dropped}  # nothing ran, so no spool: a template without python3
    r = backend.execute("cat big.log")
    assert r.exit_code == 0 and r.truncated is True
    assert r.output.startswith("[262144 bytes of output were lost before they could be read")
    assert r.output.endswith("... Output truncated at 200 bytes.")


BURST = "python3 -c \"import sys; sys.stdout.write('x' * 500 * 1024); sys.stderr.write('e' * 2000)\""


def test_output_the_stream_missed_is_read_back_from_the_spool() -> None:
    # The standard suite's 500 KiB burst: printed before the stream attached, so
    # the guest's ring kept only its end. The relay's spool has all of it.
    fake = FakePlatinum()
    fake.ring_bytes = 1024
    backend = backend_on(fake)
    r = backend.execute(BURST)
    assert (r.exit_code, r.truncated) == (0, False)
    assert r.output == "x" * 500 * 1024 + "\n" + "e" * 2000
    [spool] = spools(fake)
    assert spool.startswith("/tmp/.deepagents-run-") and not os.path.exists(spool)
    assert [q["path"][0] for _m, _p, q, _b in fake.calls("GET", "/files")] == [f"{spool}/1", f"{spool}/2"]
    assert fake.calls("POST", "/exec")[-1][3]["cmd"] == ["rm", "-rf", "--", spool]


def test_a_spooled_stream_is_still_cut_at_the_limit() -> None:
    fake = FakePlatinum()
    fake.ring_bytes = 1024
    backend = backend_on(fake, max_output_bytes=300 * 1024)
    r = backend.execute(BURST)
    assert r.truncated is True and "lost before" not in r.output
    assert r.output == "x" * 300 * 1024 + f"\n\n... Output truncated at {300 * 1024} bytes."


def test_a_large_output_the_stream_kept_needs_no_read_back() -> None:
    fake = FakePlatinum()  # no ring loss: the stream had it all
    backend = backend_on(fake)
    r = backend.execute(BURST)
    assert r.output == "x" * 500 * 1024 + "\n" + "e" * 2000 and r.truncated is False
    assert not fake.calls("GET", "/files")
    [spool] = spools(fake)
    assert not os.path.exists(spool)  # the relay kept it (> 128 KiB); the backend removed it
    assert fake.calls("POST", "/exec")[-1][3]["cmd"] == ["rm", "-rf", "--", spool]
    # Through one exec request (a timeout up to 80 s) it was never at risk.
    r = backend.execute(BURST, timeout=30)
    assert r.output == "x" * 500 * 1024 + "\n" + "e" * 2000 and r.truncated is False


def test_short_output_costs_no_extra_request() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    assert backend.execute("echo hi").output == "hi\n"
    [spool] = spools(fake)
    assert not os.path.exists(spool)  # the relay removed its own spool
    assert not fake.calls("GET", "/files") and not fake.calls("POST", "/exec")


def test_the_relay_keeps_exit_codes_signals_and_background_children(tmp_path: Path) -> None:
    import time

    fake = FakePlatinum()
    backend = backend_on(fake, workdir=str(tmp_path))
    assert backend.execute("exit 7").exit_code == 7
    assert backend.execute("kill -9 $$").exit_code == 137  # 128 + SIGKILL, as the guest reports it
    assert backend.execute("pwd; [[ -n bash ]] && echo bash").output == f"{tmp_path}\nbash\n"
    # A background child holding the output open does not hold the command.
    started = time.monotonic()
    r = backend.execute("sleep 4 & echo started")
    assert r.output == "started\n" and r.exit_code == 0
    assert time.monotonic() - started < 2


def test_a_timed_out_process_has_its_spool_removed(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(pda, "_EXEC_MAX_S", 0)  # a 1 s timeout takes the managed path
    fake = FakePlatinum()
    backend = backend_on(fake)
    r = backend.execute("echo early; sleep 5; echo late", timeout=1)
    assert r.exit_code == 124 and "early" in r.output and "late" not in r.output
    [spool] = spools(fake)
    assert not os.path.exists(spool)  # the guest killed the relay before it could clean up
    assert fake.calls("POST", "/exec")[-1][3]["cmd"] == ["rm", "-rf", "--", spool]


def test_refusals_become_error_responses_and_oversized_output_is_not_rerun() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    fake.exec_hook = lambda argv, ms: {"http_status": 500, "code": "internal"}
    r = backend.execute("echo hi", timeout=5)
    assert r.exit_code == 1 and r.output.startswith("Error executing command (ServerError)")

    fake.exec_hook = lambda argv, ms: {"http_status": 413, "code": "output_too_large"}
    before = len(fake.calls("POST", "/exec"))
    r = backend.execute("yes | head -c 20000000", timeout=5)
    assert r.exit_code is None and r.truncated is True and "16 MiB" in r.output
    assert len(fake.calls("POST", "/exec")) == before + 1  # sent once, not retried


def test_a_command_the_guest_cannot_start_reports_its_error() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    fake.exec_hook = lambda argv, ms: {"ok": False, "exit_code": 127, "error": 'exec: "sh": executable file not found'}
    r = backend.execute("anything", timeout=5)
    assert r.exit_code == 127 and "executable file not found" in r.output


def test_workdir_is_created_and_used(tmp_path: Path) -> None:
    fake = FakePlatinum()
    work = tmp_path / "work" / "dir"
    backend = backend_on(fake, workdir=str(work))
    assert backend.execute("pwd", timeout=5).output == f"{work}\n"
    assert backend.execute("echo x > made.txt && cat made.txt", timeout=5).output == "x\n"
    assert (work / "made.txt").read_text() == "x\n"


def test_a_stopped_sandbox_is_started_on_demand(tmp_path: Path) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    fake.sandboxes[backend.id]["state"] = "stopped"
    assert backend.execute("echo back", timeout=5).output == "back\n"
    assert len(fake.calls("POST", "/start")) == 1
    fake.sandboxes[backend.id]["state"] = "archived"
    target = str(tmp_path / "after-start.txt")
    assert backend.upload_files([(target, b"ok")])[0].error is None
    assert len(fake.calls("POST", "/start")) == 2
    assert Path(target).read_bytes() == b"ok"


def test_async_execute_runs_in_a_thread() -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    r = asyncio.run(backend.aexecute("echo async", timeout=5))
    assert (r.output, r.exit_code) == ("async\n", 0)


# ── Deep Agents file operations ──────────────────────────────────────────


def test_file_operations_take_the_one_request_path_and_are_not_truncated(tmp_path: Path) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake, max_output_bytes=10)  # would cut any agent command
    path = str(tmp_path / "big.txt")
    text = "".join(f"line {i}\n" for i in range(500))
    assert backend.write(path, text).error is None
    read = backend.read(path, limit=1000)
    assert read.error is None and read.file_data is not None
    assert read.file_data["content"] == text[:-1]  # read() joins lines; the last newline is not content
    assert not fake.calls("POST", "/processes")  # 30 min default, yet no managed process
    assert all(body["timeout_ms"] == 80_000 for _m, _p, _q, body in fake.calls("POST", "/exec"))
    # An agent command after them is cut again: the marker is per call.
    assert backend.execute("seq 100").truncated is True


def test_deep_agents_file_operations_round_trip(tmp_path: Path) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    src = tmp_path / "proj" / "src"
    app = str(src / "app.py")
    assert backend.write(app, "def greet():\n    return 'hello'\n").error is None
    assert (src / "app.py").exists()
    edit = backend.edit(app, "'hello'", "'hi'")
    assert edit.error is None and edit.occurrences == 1
    assert (src / "app.py").read_text() == "def greet():\n    return 'hi'\n"
    assert backend.read(app).file_data is not None

    listing = backend.ls(str(src))
    assert listing.error is None and [e["path"] for e in listing.entries or []] == [app]
    grep = backend.grep("return", path=str(tmp_path))
    assert grep.error is None and [(m["path"], m["line"]) for m in grep.matches or []] == [(app, 2)]
    glob = backend.glob("**/*.py", path=str(tmp_path))
    assert glob.error is None and [m["path"] for m in glob.matches or []] == [app]
    assert backend.read(str(tmp_path / "missing.txt")).error
    assert backend.delete(app).error is None and not (src / "app.py").exists()
    assert backend.delete(app).error  # gone

    async def async_ops() -> None:
        assert (await backend.awrite(app, "x = 1\n")).error is None
        assert (await backend.aedit(app, "x = 1", "x = 2")).error is None
        assert (await backend.aread(app)).file_data is not None
        assert [m["path"] for m in (await backend.agrep("x = 2", path=str(tmp_path))).matches or []] == [app]
        assert [e["path"] for e in (await backend.als(str(src))).entries or []] == [app]
        assert [m["path"] for m in (await backend.aglob("*.py", path=str(src))).matches or []] == [app]

    asyncio.run(async_ops())
    assert not fake.calls("POST", "/processes")


# ── upload_files / download_files ────────────────────────────────────────


def test_upload_and_download_round_trip_with_partial_success(tmp_path: Path) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    ok = str(tmp_path / "a" / "b" / "data.bin")
    (tmp_path / "file").write_text("not a dir")
    up = backend.upload_files([
        (ok, b"\x00\x01binary"),
        ("relative.txt", b"x"),
        (str(tmp_path), b"x"),
        (str(tmp_path / "file" / "under"), b"x"),
        (str(tmp_path / "x" / ".." / "y"), b"x"),
    ])
    assert [(r.path, r.error) for r in up] == [
        (ok, None),
        ("relative.txt", "invalid_path"),
        (str(tmp_path), "is_directory"),
        (str(tmp_path / "file" / "under"), "invalid_path"),
        (str(tmp_path / "x" / ".." / "y"), "invalid_path"),
    ]
    down = backend.download_files([ok, "rel", str(tmp_path / "nope"), str(tmp_path), str(tmp_path / "file" / "under")])
    assert [(r.content, r.error) for r in down] == [
        (b"\x00\x01binary", None),
        (None, "invalid_path"),
        (None, "file_not_found"),
        (None, "is_directory"),
        (None, "file_not_found"),
    ]


def test_file_errors_map_permission_and_keep_unknown_messages(tmp_path: Path) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    fake.files_hook = lambda method, path: (
        FakePlatinum._err(403, "permission_denied", "cannot write: permission denied") if path.endswith("ro")
        else FakePlatinum._err(507, "disk_full", "the sandbox's disk is full")
    )
    up = backend.upload_files([("/ro", b"x"), ("/full", b"x")])
    assert up[0].error == "permission_denied"
    assert up[1].error is not None and "disk_full" in up[1].error


def test_large_files_move_in_parts_and_ranges(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    monkeypatch.setattr(pda, "_MAX_UPLOAD_PART_BYTES", 10)
    monkeypatch.setattr(pda, "_MAX_RANGE_READ_BYTES", 7)
    monkeypatch.setattr(pda, "_UPLOAD_PARTS_ROOT", str(tmp_path))
    fake.max_read_bytes = 16
    payload = bytes(range(256)) * 2
    target = str(tmp_path / "deep" / "big.bin")
    assert backend.upload_files([(target, payload)])[0].error is None
    assert Path(target).read_bytes() == payload
    part_puts = [q["path"][0] for _m, _p, q, _b in fake.calls("PUT", "/files")]
    assert len(part_puts) == 52 and all("/.deepagents-upload-" in p for p in part_puts)
    assert not any(Path(p).parent.exists() for p in part_puts)  # parts removed after the join
    assert backend.download_files([target])[0].content == payload
    assert len([q for _m, _p, q, _b in fake.calls("GET", "/files") if "offset" in q]) == 74


def test_uploads_shrink_their_parts_to_the_limit_a_413_states(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakePlatinum()
    backend = backend_on(fake)
    monkeypatch.setattr(pda, "_MAX_UPLOAD_PART_BYTES", 10)
    monkeypatch.setattr(pda, "_UPLOAD_PARTS_ROOT", str(tmp_path / "parts"))
    fake.max_write_bytes = 6  # this deployment's per-write cap, below the backend's part size
    small, big = str(tmp_path / "small.bin"), str(tmp_path / "big.bin")
    up = backend.upload_files([(small, b"12345678"), (big, bytes(range(40)))])
    assert [u.error for u in up] == [None, None]
    assert Path(small).read_bytes() == b"12345678" and Path(big).read_bytes() == bytes(range(40))
    sizes = [int(b) for b in fake.put_sizes]
    # small: the whole file (refused), then parts of 6 + 2.
    # big: a 10-byte part (refused), then parts of 6 until 40 bytes are sent.
    assert sizes == [8, 6, 2, 10, 6, 6, 6, 6, 6, 6, 4]
    # A 413 that names no limit is that file's error, not a loop.
    fake.files_hook = lambda method, path: httpx.Response(413, text="<html>413</html>")
    assert backend.upload_files([(small, b"x" * 20)])[0].error is not None


# ── lifecycle ────────────────────────────────────────────────────────────


def test_create_waits_names_and_close_deletes() -> None:
    fake = FakePlatinum()
    backend = PlatinumSandbox.create(client=fake.client(), cpu=1, ram_mb=1024, env={"A": "1"}, region="eu")
    _m, _p, query, body = fake.calls("POST")[0]
    assert body["name"].startswith("deepagents-") and len(body["name"]) == len("deepagents-") + 12
    assert (body["cpu"], body["ram_mb"], body["env"], body["region"]) == (1, 1024, {"A": "1"}, "eu")
    assert query["wait_for_state"] == ["running"] and query["wait_timeout_ms"] == ["120000"]
    sid = backend.id
    assert backend.sandbox.id == sid
    with backend:
        assert backend.execute("echo in", timeout=5).output == "in\n"
    assert fake.sandboxes[sid]["state"] == "deleted"
    backend.close()  # idempotent
    assert len(fake.calls("DELETE")) == 1


def test_connect_leaves_the_sandbox_and_delete_sandbox_is_idempotent() -> None:
    fake = FakePlatinum()
    sid = fake.add()
    with PlatinumSandbox.connect(sid, client=fake.client()) as backend:
        assert backend.id == sid
    assert fake.sandboxes[sid]["state"] == "running"
    backend.delete_sandbox()
    backend.delete_sandbox()  # already gone: a 404, not an error
    assert fake.sandboxes[sid]["state"] == "deleted"
    with pytest.raises(NotFoundError):
        PlatinumSandbox.connect("sbx_missing", client=fake.client())


def test_wrapping_an_existing_sandbox_handle() -> None:
    fake = FakePlatinum()
    sbx = fake.client().sandboxes.connect(fake.add())
    backend = PlatinumSandbox(sandbox=sbx)
    assert backend.id == sbx.id and backend.execute("echo w", timeout=5).output == "w\n"
    backend.close()
    assert fake.sandboxes[sbx.id]["state"] == "running"


def test_a_failed_create_wait_deletes_the_orphan() -> None:
    fake = FakePlatinum()
    fake.create_state = "failed"
    with pytest.raises(PlatinumError) as caught:
        PlatinumSandbox.create(client=fake.client())
    assert caught.value.code == "terminal_state"
    assert [s["state"] for s in fake.sandboxes.values()] == ["deleted"]


def test_option_validation() -> None:
    fake = FakePlatinum()
    sbx = fake.client().sandboxes.connect(fake.add())
    with pytest.raises(ValueError):
        PlatinumSandbox(sandbox=sbx, timeout=-1)
    with pytest.raises(ValueError):
        PlatinumSandbox(sandbox=sbx, max_output_bytes=0)
    with pytest.raises(ValueError):
        PlatinumSandbox(sandbox=sbx, workdir="relative")
    with pytest.raises(ValueError):
        PlatinumSandbox(sandbox=sbx).execute("true", timeout=-5)
    with pytest.raises(ValueError):
        PlatinumSandbox.create(client=fake.client(), token="t")


# ── the agent ────────────────────────────────────────────────────────────


class ScriptedChatModel(GenericFakeChatModel):
    """GenericFakeChatModel that accepts the agent's tools and replays a script."""

    def bind_tools(self, tools: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        return self


def call(name: str, n: int, **args: Any) -> AIMessage:
    return AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"call_{n}", "type": "tool_call"}])


def test_a_deep_agent_runs_its_tools_in_the_sandbox(tmp_path: Path) -> None:
    from deepagents import create_deep_agent

    fake = FakePlatinum()
    backend = backend_on(fake)
    hello = str(tmp_path / "hello.py")
    model = ScriptedChatModel(messages=iter([
        call("write_file", 1, file_path=hello, content="print('hello from the sandbox')\n"),
        call("execute", 2, command=f"python3 {hello}"),
        call("edit_file", 3, file_path=hello, old_string="hello", new_string="bye"),
        call("read_file", 4, file_path=hello),
        call("ls", 5, path=str(tmp_path)),
        AIMessage(content="done"),
    ]))
    agent = create_deep_agent(model=model, backend=backend, system_prompt="Work in the sandbox.")
    result = agent.invoke({"messages": [{"role": "user", "content": "Write hello.py and run it."}]})
    tools = {m.name: str(m.content) for m in result["messages"] if isinstance(m, ToolMessage)}
    assert set(tools) == {"write_file", "execute", "edit_file", "read_file", "ls"}
    assert "hello from the sandbox" in tools["execute"] and "exit code 0" in tools["execute"]
    assert "print('bye from the sandbox')" in tools["read_file"]
    assert hello in tools["ls"]
    assert result["messages"][-1].content == "done"
    assert f"python3 {hello}" in ran_commands(fake)
    assert Path(hello).read_text() == "print('bye from the sandbox')\n"


# ── the Deep Agents CLI provider ─────────────────────────────────────────


def test_dcode_finds_the_provider_under_its_entry_point() -> None:
    import tomllib

    pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
    entry_points = tomllib.loads(pyproject.read_text())["project"]["entry-points"]
    assert entry_points["deepagents_code.sandbox_providers"] == {
        "platinum": "platinum.deepagents:PlatinumSandboxProvider"}
    assert pda.PlatinumSandboxProvider.__module__ == "platinum.deepagents"


def test_the_cli_provider_builds_without_a_key(monkeypatch: pytest.MonkeyPatch) -> None:
    # dcode builds every entry-point provider just to read its metadata.
    monkeypatch.delenv("PT_TOKEN", raising=False)
    provider = pda.PlatinumSandboxProvider()
    with pytest.raises(ValueError, match="PT_TOKEN"):
        provider.get_or_create()


def test_the_cli_provider_creates_attaches_and_deletes() -> None:
    fake = FakePlatinum()
    provider = pda.PlatinumSandboxProvider()
    provider._client = fake.client()
    backend = provider.get_or_create(template="pt-base", cpu=2, region="eu", timeout=600)
    _m, _p, _q, body = fake.calls("POST")[0]
    assert (body["template"], body["cpu"], body["region"]) == ("pt-base", 2, "eu")
    assert isinstance(backend, PlatinumSandbox)
    assert (backend._workdir, backend._default_timeout) == (pda.CLI_WORKDIR, 600)
    attached = provider.get_or_create(sandbox_id=backend.id)
    assert attached.id == backend.id and len(fake.calls("POST", "/v1/sandboxes")) == 1
    assert attached._workdir == pda.CLI_WORKDIR
    provider.delete(sandbox_id=backend.id)
    provider.delete(sandbox_id=backend.id)  # already gone: not an error
    assert fake.sandboxes[backend.id]["state"] == "deleted"
    with pytest.raises(ValueError, match="unsupported"):
        provider.get_or_create(snapshot="x")
    with pytest.raises(ValueError, match="sandbox_id"):
        provider.get_or_create(sandbox_id=backend.id, cpu=2)
    # dcode's async path
    created = asyncio.run(provider.aget_or_create())
    asyncio.run(provider.adelete(sandbox_id=created.id))
    assert fake.sandboxes[created.id]["state"] == "deleted"


def test_the_cli_provider_describes_itself_and_reads_the_cli_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    import dataclasses
    import types

    @dataclasses.dataclass(frozen=True)
    class SandboxInstallHint:
        kind: str
        name: str

    @dataclasses.dataclass(frozen=True)
    class SandboxProviderMetadata:
        name: str
        working_dir: str
        install: Any = None
        supports_sandbox_id: bool = True
        supports_snapshot_name: bool = False
        backend_module: Optional[str] = None

    provider_module = types.ModuleType("deepagents_code.integrations.sandbox_provider")
    provider_module.SandboxInstallHint = SandboxInstallHint  # type: ignore[attr-defined]
    provider_module.SandboxProviderMetadata = SandboxProviderMetadata  # type: ignore[attr-defined]
    config_module = types.ModuleType("deepagents_code.model_config")
    config_module.resolve_env_var = lambda name: {"PT_TOKEN": "from-dcode"}.get(name)  # type: ignore[attr-defined]
    for name, module in (("deepagents_code", types.ModuleType("deepagents_code")),
                         ("deepagents_code.integrations", types.ModuleType("deepagents_code.integrations")),
                         ("deepagents_code.integrations.sandbox_provider", provider_module),
                         ("deepagents_code.model_config", config_module)):
        monkeypatch.setitem(sys.modules, name, module)
    meta = pda.PlatinumSandboxProvider().metadata
    assert meta == SandboxProviderMetadata(
        name="platinum", working_dir="/workspace", install=SandboxInstallHint(kind="package", name="platinum-sdk"),
        supports_sandbox_id=True, supports_snapshot_name=False, backend_module="platinum.deepagents")
    assert pda._cli_env("PT_TOKEN") == "from-dcode" and pda._cli_env("PT_API_URL") is None


def test_commands_run_where_the_cli_says_they_do(monkeypatch: pytest.MonkeyPatch) -> None:
    import types

    class Registry:
        @staticmethod
        def load() -> "Registry":
            return Registry()

        def get_metadata(self, name: str) -> Any:
            assert name == "platinum"
            return types.SimpleNamespace(working_dir="/srv/agent")

    registry_module = types.ModuleType("deepagents_code.integrations.sandbox_registry")
    registry_module.SandboxRegistry = Registry  # type: ignore[attr-defined]
    for name, module in (("deepagents_code", types.ModuleType("deepagents_code")),
                         ("deepagents_code.integrations", types.ModuleType("deepagents_code.integrations")),
                         ("deepagents_code.integrations.sandbox_registry", registry_module)):
        monkeypatch.setitem(sys.modules, name, module)
    fake = FakePlatinum()
    provider = pda.PlatinumSandboxProvider()
    provider._client = fake.client()
    assert provider.get_or_create()._workdir == "/srv/agent"  # a config file's working_dir


def test_dcode_registry_lists_and_builds_the_provider() -> None:
    registry_module = pytest.importorskip("deepagents_code.integrations.sandbox_registry")
    from deepagents_code.integrations.sandbox_config import SandboxConfig
    from deepagents_code.integrations.sandbox_provider import SandboxProvider

    registry = registry_module.SandboxRegistry(config=SandboxConfig(), include_entry_points=True)
    assert "platinum" in registry.available_providers()
    provider = registry.create_provider("platinum")
    assert isinstance(provider, pda.PlatinumSandboxProvider) and isinstance(provider, SandboxProvider)
    meta = registry.get_metadata("platinum")
    assert (meta.working_dir, meta.supports_sandbox_id, meta.supports_snapshot_name) == ("/workspace", True, False)


def test_importing_platinum_does_not_import_deepagents() -> None:
    code = "import sys, platinum; sys.exit(1 if any(m == 'deepagents' or m.startswith('deepagents.') for m in sys.modules) else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
