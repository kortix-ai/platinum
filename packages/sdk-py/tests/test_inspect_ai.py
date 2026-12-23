"""Offline tests for platinum.inspect_ai, the Inspect AI sandbox environment.

Every request goes to FakePlatinum through httpx.MockTransport. Its "guest" is
this machine: exec and managed processes run the argv the provider sends (its
/bin/sh wrapper included) as a local subprocess, and the filesystem API reads
and writes real files. Tests only touch paths under pytest's tmp_path.
Switching users needs root, so those paths are checked by what the provider
sends and how it reads the answer. Skipped when inspect-ai is not installed.
"""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from collections.abc import Iterator
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import anyio
import httpx
import pytest

pytest.importorskip("inspect_ai")

from inspect_ai.util import (  # noqa: E402
    ComposeConfig,
    OutputLimitExceededError,
    SandboxTimeoutError,
    SandboxUserUnsupportedError,
)
from inspect_ai.util._sandbox.limits import override_max_read_file_size  # noqa: E402

import platinum.inspect_ai as pia  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402
from platinum.inspect_ai import (  # noqa: E402
    PlatinumSandboxEnvironment,
    PlatinumSandboxEnvironmentConfig,
)

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


class FakePlatinum:
    """A small control plane whose guest is the local machine."""

    def __init__(self) -> None:
        self.sandboxes: dict[str, dict[str, Any]] = {}
        self.procs: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, dict[str, list[str]], Any]] = []
        #: argv -> a guest result to answer instead of running it.
        self.exec_hook: Optional[Callable[[list[str]], Optional[dict[str, Any]]]] = None
        self._n = 0

    def client(self, api_url: Optional[str] = None) -> AsyncPlatinum:
        return AsyncPlatinum(token="tok", api_url=api_url or "http://pt.test",
                             transport=httpx.MockTransport(self.handler), retries=0)

    def calls(self, method: str, suffix: str = "") -> list[tuple[str, str, dict[str, list[str]], Any]]:
        return [r for r in self.requests if r[0] == method and r[1].endswith(suffix)]

    def live(self) -> list[str]:
        return [sid for sid, s in self.sandboxes.items() if s["state"] != "deleted"]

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
        # As Platinum does: the call's process group is stopped when the call returns.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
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
            if request.method == "GET":
                rows = [{"id": sid, "state": s["state"], "name": s["name"], "metadata": s["metadata"]}
                        for sid, s in self.sandboxes.items()]
                return httpx.Response(200, json={"rows": rows, "total": len(rows), "has_more": False})
            self._n += 1
            sid = f"sbx_{self._n:04d}"
            self.sandboxes[sid] = {"state": "running", "name": body.get("name"), "metadata": body.get("metadata"),
                                   "body": body}
            return httpx.Response(201, json={"id": sid, "state": "running", "name": body.get("name")})
        sid = rest[0]
        sbx = self.sandboxes.get(sid)
        if sbx is None or sbx["state"] == "deleted":
            return httpx.Response(404, json={"code": "sandbox_not_found", "error": "sandbox not found"})
        op = rest[1] if len(rest) > 1 else ""
        if not op:
            if request.method == "DELETE":
                sbx["state"] = "deleted"
                return httpx.Response(200, json={"ok": True})
            return httpx.Response(200, json={"id": sid, "state": sbx["state"]})
        if op == "exec":
            hooked = self.exec_hook(body["cmd"]) if self.exec_hook else None
            result = hooked if hooked is not None else self.run_local(body["cmd"], body["timeout_ms"])
            return httpx.Response(200, json={"result": result, "error": None if result.get("ok") else result.get("error")})
        if op == "processes":
            return self.processes(request, rest[2:], body, query)
        if op == "files":
            return self.files(request, query)
        raise AssertionError(f"unhandled route {request.method} {url.path}")

    def processes(self, request: httpx.Request, rest: list[str], body: Any, query: dict[str, list[str]]) -> httpx.Response:
        if not rest:
            self._n += 1
            handle = f"proc_{self._n:04d}"
            hooked = self.exec_hook(body["cmd"]) if self.exec_hook else None
            result = hooked if hooked is not None else self.run_local(body["cmd"], body.get("timeout_ms"))
            self.procs[handle] = {"body": body, "result": result, "killed": False}
            return httpx.Response(200, json={"handle": handle, "pid": 100, "running": True})
        proc = self.procs[rest[0]]
        if request.method == "DELETE":
            proc["killed"] = True
            return httpx.Response(200, json={"ok": True})
        result = proc["result"]
        timed_out = bool(result.get("timed_out"))
        return httpx.Response(200, json={"handle": rest[0], "pid": 100, "running": False,
                                         "exit_code": 137 if timed_out else result["exit_code"],
                                         "timed_out": timed_out})

    def files(self, request: httpx.Request, query: dict[str, list[str]]) -> httpx.Response:
        path = query["path"][0]
        target = Path(path)
        if request.method == "PUT":
            if target.is_dir():
                return httpx.Response(409, json={"code": "not_a_file", "error": f"cannot write {path}: it is a directory"})
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(request.content)
            return httpx.Response(200, json={"ok": True, "size": len(request.content)})
        assert request.method == "GET"
        if target.is_dir():
            return httpx.Response(404, json={"code": "not_found", "error": "is a directory"})
        try:
            data = target.read_bytes()
        except FileNotFoundError:
            return httpx.Response(404, json={"code": "path_not_found", "error": f"open {path}: no such file or directory"})
        except PermissionError:
            return httpx.Response(403, json={"code": "permission_denied", "error": f"open {path}: permission denied"})
        offset, limit = int(query["offset"][0]), int(query["limit"][0])
        chunk = data[offset : offset + limit]
        eof = offset + len(chunk) >= len(data)
        return httpx.Response(206, content=chunk, headers={"x-pt-eof": "true" if eof else "false",
                                                           "x-total-bytes": str(len(data))})


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> Iterator[FakePlatinum]:
    fake = FakePlatinum()
    monkeypatch.setattr(pia, "_new_client", fake.client)
    before = set(Path("/tmp").glob(".inspect-*"))
    yield fake
    for scratch in set(Path("/tmp").glob(".inspect-*")) - before:  # the local guest's scratch directories
        shutil.rmtree(scratch, ignore_errors=True)


def run(fn: Callable[[], Any]) -> Any:
    return anyio.run(fn)


async def _env(fake: FakePlatinum, workdir: Path, **config: Any) -> tuple[PlatinumSandboxEnvironment, dict[str, Any]]:
    cfg = PlatinumSandboxEnvironmentConfig(working_dir=str(workdir), **config)
    await PlatinumSandboxEnvironment.task_init("t", cfg)
    envs = await PlatinumSandboxEnvironment.sample_init("t", cfg, {"__sample_id__": "s1"})
    env = envs["default"]
    assert isinstance(env, PlatinumSandboxEnvironment)
    return env, envs


# ── registration and config ──────────────────────────────────────────────


def test_installing_the_package_registers_the_platinum_sandbox() -> None:
    import tomllib

    from inspect_ai.util._sandbox.registry import registry_find_sandboxenv

    entry_points = tomllib.loads(PYPROJECT.read_text())["project"]["entry-points"]
    assert entry_points["inspect_ai"] == {"platinum": "platinum.inspect_ai"}
    assert registry_find_sandboxenv("platinum") is PlatinumSandboxEnvironment
    assert PlatinumSandboxEnvironment.is_docker_compatible()
    cfg = PlatinumSandboxEnvironment.config_deserialize({"image": "python:3.12-slim", "allow_internet_access": False})
    assert cfg == PlatinumSandboxEnvironmentConfig(image="python:3.12-slim", allow_internet_access=False)


def test_no_config_boots_pt_base_and_an_image_builds_inline() -> None:
    assert pia._resolve_config(None).create == {"template": "pt-base"}
    spec = pia._resolve_config(PlatinumSandboxEnvironmentConfig(image="python:3.12-slim", cpu=2, ram_mb=2048,
                                                                allow_internet_access=False, env={"A": "1"}))
    assert spec.create["image"].to_image_spec() == {"base_image": "python:3.12-slim", "steps": []}
    assert {k: v for k, v in spec.create.items() if k != "image"} == {
        "cpu": 2, "ram_mb": 2048, "allow_internet_access": False, "env": {"A": "1"}}
    assert spec.builds_image
    with pytest.raises(ValueError, match="template or an image"):
        pia._resolve_config(PlatinumSandboxEnvironmentConfig(image="x:1", template="y"))
    with pytest.raises(ValueError, match="Unrecognized"):
        pia._resolve_config("settings.json")


def test_a_compose_service_maps_to_the_sandbox(tmp_path: Path) -> None:
    compose = tmp_path / "compose.yaml"
    compose.write_text(
        "services:\n"
        "  default:\n"
        "    image: python:3.12-slim\n"
        "    command: tail -f /dev/null\n"
        "    user: agent\n"
        "    working_dir: /home/agent\n"
        "    network_mode: none\n"
        "    mem_limit: 2g\n"
        "    cpus: 1.5\n"
        "    environment: [\"MODE=eval\", \"LEVEL=3\"]\n"
        "    x-platinum:\n"
        "      region: eu\n"
        "      env: {LEVEL: \"4\"}\n"
    )
    spec = pia._resolve_config(str(compose))
    assert spec.create["image"].base == "python:3.12-slim"
    assert {k: v for k, v in spec.create.items() if k != "image"} == {
        "cpu": 2, "ram_mb": 2048, "region": "eu", "allow_internet_access": False,
        "env": {"MODE": "eval", "LEVEL": "4"}}
    assert (spec.user, spec.working_dir) == ("agent", "/home/agent")
    # x-platinum.template wins over the image, and the in-memory config works too.
    config = ComposeConfig.model_validate({"services": {"default": {"image": "ubuntu:24.04"}},
                                          "x-platinum": {"template": "my-eval"}})
    assert pia._resolve_config(config).create == {"template": "my-eval"}
    two = ComposeConfig.model_validate({"services": {"a": {"image": "x:1"}, "b": {"image": "y:1"}}})
    with pytest.raises(ValueError, match="one machine per sample"):
        pia._resolve_config(two)
    assert [pia._memory_mb(v) for v in ("512m", "1.5GiB", 1048576, "2048k")] == [512, 1536, 1, 2]


def test_a_dockerfile_becomes_template_steps(tmp_path: Path) -> None:
    (tmp_path / "app").mkdir()
    (tmp_path / "app" / "main.py").write_text("print('hi')\n")
    (tmp_path / "requirements.txt").write_text("requests\n")
    (tmp_path / "Dockerfile").write_text(
        "# eval image\n"
        "ARG BASE=python:3.12-slim\n"
        "FROM ${BASE}\n"
        "ARG VERSION=1.2\n"
        "ENV APP_HOME=/srv/app \\\n"
        "    MODE=eval\n"
        "WORKDIR $APP_HOME\n"
        "COPY requirements.txt .\n"
        "COPY app/ ./src/\n"
        "RUN pip install -r requirements.txt && \\\n"
        "    echo $VERSION\n"
        'RUN ["useradd", "-m", "agent"]\n'
        "USER agent\n"
        "CMD [\"python\", \"src/main.py\"]\n"
    )
    spec = pia._resolve_config(str(tmp_path / "Dockerfile"))
    template = spec.create["image"]
    assert template.base == "python:3.12-slim"
    ops = [(s["op"], s.get("key") or s.get("path") or s.get("cmd") or s.get("dst") or s.get("user")) for s in template.steps]
    assert ops == [
        ("env", "APP_HOME"), ("env", "MODE"), ("workdir", "/srv/app"),
        ("copy", "/srv/app/requirements.txt"), ("copy", "/srv/app/src/main.py"),
        ("run", "export VERSION=1.2; pip install -r requirements.txt && echo $VERSION"),
        ("run", "export VERSION=1.2; useradd -m agent"), ("user", "agent"),
    ]
    assert (spec.user, spec.working_dir) == ("agent", "/srv/app")
    (tmp_path / "Dockerfile").write_text("FROM python:3.12 AS build\nFROM python:3.12-slim\n")
    with pytest.raises(ValueError, match="multi-stage"):
        pia._resolve_config(str(tmp_path / "Dockerfile"))
    (tmp_path / "Dockerfile").write_text("FROM python:3.12-slim\nSHELL [\"/bin/bash\", \"-c\"]\n")
    with pytest.raises(ValueError, match="SHELL is not supported"):
        pia._resolve_config(str(tmp_path / "Dockerfile"))


def test_dockerfile_variables_follow_buildkit(tmp_path: Path) -> None:
    (tmp_path / "Dockerfile").write_text(
        "ARG PYV\n"
        "FROM python:${PYV:-3.12}-slim\n"
        "ARG TARGETARCH\n"
        "ARG EMPTY=\n"
        "ENV MODE=${MODE:-production} ARCH=$TARGETARCH DASH=${EMPTY-unset} PLUS=${MODE:+on} LITERAL=\\$HOME\n"
    )
    template = pia._resolve_config(str(tmp_path / "Dockerfile")).create["image"]
    assert template.base == "python:3.12-slim"
    assert {s["key"]: s["value"] for s in template.steps} == {
        "MODE": "production", "ARCH": "amd64", "DASH": "", "PLUS": "on", "LITERAL": "$HOME"}
    assert pia._template_from_dockerfile(tmp_path / "Dockerfile", tmp_path, {"PYV": "3.13"})[0].base == "python:3.13-slim"
    (tmp_path / "Dockerfile").write_text("FROM python:3.12\nENV A=${B#prefix}\n")
    with pytest.raises(ValueError, match="not supported"):
        pia._resolve_config(str(tmp_path / "Dockerfile"))


def test_copy_keeps_to_the_context_and_dockerignore(tmp_path: Path) -> None:
    ctx = tmp_path / "ctx"
    (ctx / "app" / "secrets").mkdir(parents=True)
    (ctx / "app" / "main.py").write_text("print(1)\n")
    (ctx / "app" / ".env").write_text("TOKEN=abc\n")
    (ctx / "app" / "secrets" / "flag.txt").write_text("flag{x}\n")
    (ctx / "app" / "secrets" / "keep.txt").write_text("public\n")
    outside = tmp_path / "outside.txt"
    outside.write_text("SECRET=hunter2\n")
    (ctx / "app" / "link").symlink_to(outside)
    (ctx / "toplink").symlink_to(outside)
    (ctx / ".dockerignore").write_text("**/.env\napp/secrets\n!app/secrets/keep.txt\n")
    (ctx / "Dockerfile").write_text("FROM python:3.12-slim\nCOPY app /srv/app\n")
    template = pia._resolve_config(str(ctx / "Dockerfile")).create["image"]
    copies = {s["dst"]: s for s in template.steps if s["op"] == "copy"}
    assert sorted(copies) == ["/srv/app/main.py", "/srv/app/secrets/keep.txt"]
    links = [s["cmd"] for s in template.steps if s["op"] == "run"]
    assert links == ["mkdir -p /srv/app && ln -sfn " + str(outside) + " /srv/app/link"]  # a link, not the bytes
    assert all("hunter2" not in json.dumps(s) and "abc" not in json.dumps(s) for s in template.steps)
    (ctx / "Dockerfile").write_text("FROM python:3.12-slim\nCOPY toplink /srv/x\n")
    with pytest.raises(ValueError, match="outside the build context"):
        pia._resolve_config(str(ctx / "Dockerfile"))
    (ctx / "Dockerfile").write_text("FROM python:3.12-slim\nCOPY app/.env /srv/x\n")
    with pytest.raises(FileNotFoundError, match="dockerignore"):
        pia._resolve_config(str(ctx / "Dockerfile"))


def test_copy_after_a_user_switch_places_files_as_root(tmp_path: Path) -> None:
    (tmp_path / "task.py").write_text("print(1)\n")
    (tmp_path / "Dockerfile").write_text(
        "FROM python:3.12-slim\nRUN useradd -m agent\nUSER agent:agent\nWORKDIR /home/agent\nCOPY task.py .\n")
    spec = pia._resolve_config(str(tmp_path / "Dockerfile"))
    ops = [(s["op"], s.get("user") or s.get("dst") or s.get("path")) for s in spec.create["image"].steps][1:]
    assert ops == [("user", "agent:agent"), ("workdir", "/home/agent"), ("user", "root"),
                   ("copy", "/home/agent/task.py"), ("user", "agent:agent")]
    assert (spec.user, spec.working_dir) == ("agent:agent", "/home/agent")


# ── lifecycle ────────────────────────────────────────────────────────────


def test_a_sample_gets_its_own_sandbox_and_cleanup_deletes_it(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, envs = await _env(fake, tmp_path / "work", cpu=2, allow_internet_access=False)
        body = fake.sandboxes[env.sandbox.id]["body"]
        assert body["template"] == "pt-base" and body["cpu"] == 2 and body["allow_internet_access"] is False
        assert body["name"].startswith("inspect-t-s1-") and len(body["name"]) <= 63
        assert body["metadata"]["created_by"] == "inspect-ai" and body["metadata"]["inspect_task"] == "t"
        assert (tmp_path / "work").is_dir()  # the working directory is made at start
        await PlatinumSandboxEnvironment.sample_cleanup("t", None, envs, False)
        assert fake.live() == []
        await PlatinumSandboxEnvironment.task_cleanup("t", None, True)
        assert len(fake.calls("DELETE")) == 1

    run(main)


def test_interrupted_samples_and_unanswered_creates_are_deleted(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        _env1, envs = await _env(fake, tmp_path)
        # Inspect calls a sample whose setup failed "interrupted": it is deleted all the same.
        await PlatinumSandboxEnvironment.sample_cleanup("t", None, envs, True)
        assert fake.live() == []
        # A create whose answer never came made a sandbox only its run tag names: task cleanup finds it.
        async with fake.client() as c:
            orphan = await c.sandboxes.create(template="pt-base", metadata={"inspect_run_id": pia._run_id.get()})
            other_run = await c.sandboxes.create(template="pt-base", metadata={"inspect_run_id": "another-run"})
        await PlatinumSandboxEnvironment.task_cleanup("t", None, True)
        assert fake.live() == [other_run.id] and orphan.id not in fake.live()

    run(main)


def test_cli_cleanup_deletes_only_what_inspect_made_here(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        await _env(fake, tmp_path)
        async with fake.client() as c:
            other = await c.sandboxes.create(template="pt-base", name="keep-me")
            colleague = await c.sandboxes.create(template="pt-base", metadata={
                "created_by": "inspect-ai", "inspect_owner": "someone-else"})
        await PlatinumSandboxEnvironment.cli_cleanup(None)
        assert sorted(fake.live()) == sorted([other.id, colleague.id])
        await PlatinumSandboxEnvironment.cli_cleanup(colleague.id)
        assert fake.live() == [other.id]

    run(main)


# ── exec ─────────────────────────────────────────────────────────────────


def test_exec_runs_in_the_working_directory_with_env_and_input(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        cmd = ["sh", "-c", "pwd; echo $GREETING; cat; echo err >&2; exit 3"]
        r = await env.exec(cmd, input="from stdin\n", env={"GREETING": "hi there"}, timeout=10)
        assert (r.success, r.returncode, r.stdout, r.stderr) == (False, 3, f"{tmp_path}\nhi there\nfrom stdin\n", "err\n")
        argv = fake.calls("POST", "/exec")[-1][3]["cmd"]
        assert argv[:3] == ["/bin/sh", "-c", pia._EXEC_SCRIPT] and argv[13:] == cmd
        assert not any("hi there" in a for a in argv)  # values travel in a root-only file, never in argv
        env_file, stdin_file = argv[9], argv[5]
        assert env_file.startswith(env._scratch + "/env-") and not Path(env_file).exists()
        assert stdin_file.startswith(env._scratch + "/stdin-") and not Path(stdin_file).exists()
        assert Path(env._scratch).stat().st_mode & 0o777 == 0o700  # no other user reads what waits there
        (tmp_path / "sub").mkdir()
        assert (await env.exec(["pwd"], cwd="sub", timeout=10)).stdout == f"{tmp_path}/sub\n"
        # no input: stdin is at end of file, never a hang
        assert (await env.exec(["cat"], timeout=10)).stdout == ""

    run(main)


def test_exec_timeouts_pick_the_route_and_raise(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        # the script enforces the timeout; Platinum's deadline is 10 s behind it, up to one exec request's 80
        assert (await env.exec(["echo", "one"], timeout=70)).stdout == "one\n"
        sent = fake.calls("POST", "/exec")[-1][3]
        assert (sent["timeout_ms"], sent["cmd"][10]) == (80_000, "70")
        # past one exec request, or none: a managed process whose output comes back from files
        r = await env.exec(["sh", "-c", "echo out; echo err >&2"], timeout=71)
        assert (r.stdout, r.stderr) == ("out\n", "err\n")
        start = fake.calls("POST", "/processes")[-1][3]
        assert start["timeout_ms"] == 81_000
        out_file = start["cmd"][6]
        assert out_file.startswith(env._scratch + "/exec-") and not Path(out_file).exists()
        assert (await env.exec(["echo", "no timeout"])).stdout == "no timeout\n"
        assert "timeout_ms" not in fake.calls("POST", "/processes")[-1][3]
        with pytest.raises(SandboxTimeoutError) as e:
            await env.exec(["sh", "-c", "echo started; sleep 5"], timeout=1)
        assert e.value.reason == "command" and e.value.truncated_output == "started\n"

    run(main)


def test_exec_reports_signals_and_unexecutable_commands_as_docker_does(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        r = await env.exec(["sh", "-c", "kill -TERM $$"], timeout=30)
        assert (r.returncode, r.stderr) == (143, "")  # the wrapper's "Terminated" stays out of stderr
        (tmp_path / "data.txt").write_text("not a program")
        with pytest.raises(PermissionError):
            await env.exec([str(tmp_path / "data.txt")], timeout=10)
        r = await env.exec(["definitely-not-a-command-xyz"], timeout=10)
        assert r.returncode == 127 and "definitely-not-a-command-xyz" in r.stderr  # a result, not an exception

    run(main)


@pytest.mark.skipif(not os.path.exists("/usr/bin/setsid"), reason="the watcher runs only where setsid is")
@pytest.mark.parametrize("shell", ["sh", "dash", "bash", "busybox"])
def test_the_watcher_of_a_command_that_ends_at_once_leaves_nothing_behind(shell: str, tmp_path: Path) -> None:
    if (path := shutil.which(shell)) is None:
        pytest.skip(f"no {shell}")
    # The command ends just after the watcher started its sleep, and the watcher is held there until the call returned.
    sleeps = '/bin/sleep "$limit" &'
    assert pia._EXEC_SCRIPT.count(sleeps) == 1
    script = pia._EXEC_SCRIPT.replace(sleeps, sleeps + ' : >"$READY"; /bin/cat "$HOLD";')
    ready, hold = tmp_path / "ready", tmp_path / "hold"
    os.mkfifo(hold)
    limit = f"60.{os.getpid()}"  # tells this run's sleep from any other's
    command = 'until [ -e "$READY" ]; do sleep 0.01; done; kill -TERM $$'
    argv = [path, *(["sh"] if shell == "busybox" else []), "-c", script, pia._EXEC_NAME,
            "/", "", "", "", "", "", limit, str(tmp_path / "pid"), "/usr/bin/setsid", "sh", "-c", command]
    proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
                            env={**os.environ, "READY": str(ready), "HOLD": str(hold)})
    try:
        # Returns at the end of both outputs, so a watcher or a sleep that holds one of them runs into the timeout.
        assert (proc.communicate(timeout=10), proc.returncode) == ((b"", b""), 143)
        for _ in range(100):
            with contextlib.suppress(OSError):  # no reader: the watcher is not held, or no longer
                os.close(os.open(hold, os.O_WRONLY | os.O_NONBLOCK))
            rows = subprocess.run(["ps", "-eo", "args="], capture_output=True, text=True).stdout.splitlines()
            if not (left := [row for row in rows if row.strip() == f"/bin/sleep {limit}"]):
                break
            time.sleep(0.05)
        assert left == []
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)


def test_a_background_server_outlives_its_command_and_a_timeout_stops_the_group(
        fake: FakePlatinum, tmp_path: Path) -> None:
    def alive(token: str) -> bool:  # a `sleep` process with this argument (not a shell whose argv mentions it)
        rows = subprocess.run(["ps", "-eo", "comm=,args="], capture_output=True, text=True).stdout.splitlines()
        return any(row.split(None, 1)[0] == "sleep" and row.rstrip().endswith(token) for row in rows if row.strip())

    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        # Inspect's tools server starts this way, and must outlive the call that started it.
        r = await env.exec(["sh", "-c", "sleep 31.731 >/dev/null 2>&1 & echo $!"], timeout=10)
        server = int(r.stdout)
        try:
            assert alive("sleep 31.731")
        finally:
            os.kill(server, signal.SIGKILL)
        with pytest.raises(SandboxTimeoutError):
            await env.exec(["sh", "-c", "sleep 31.732 & sleep 31.733"], timeout=1)
        await anyio.sleep(0.5)
        assert not alive("sleep 31.732") and not alive("sleep 31.733")
        # a command's own exit 124 and a fast SIGTERM death are not timeouts
        assert (await env.exec(["sh", "-c", "exit 124"], timeout=30)).returncode == 124
        assert (await env.exec(["sh", "-c", "kill -TERM $$"], timeout=30)).returncode == 143

    run(main)


def test_numeric_and_group_users_switch_with_setpriv_and_runuser(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        # As root these switch; elsewhere the tool says it may not, which still shows which one ran.
        r = await env.exec(["id", "-u"], user="1000", timeout=10)
        assert r.stdout == "1000\n" or "setpriv" in r.stderr, r
        r = await env.exec(["id", "-un"], user="nobody:nogroup", timeout=10)
        assert r.stdout == "nobody\n" or "runuser" in r.stderr, r
        with pytest.raises(ValueError, match="identifiers"):
            await env.exec(["true"], env={"BAD-NAME": "x"}, timeout=10)

    run(main)


def test_exec_output_past_inspects_limit_raises(fake: FakePlatinum, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from inspect_ai.util._sandbox import limits

    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        with limits.override_max_exec_output_size(10):
            with pytest.raises(OutputLimitExceededError):
                await env.exec(["sh", "-c", "printf 'x%.0s' $(seq 20)"], timeout=10)
            with pytest.raises(OutputLimitExceededError):
                await env.exec(["sh", "-c", "printf 'x%.0s' $(seq 20)"])

    run(main)


def test_exec_as_another_user_goes_through_runuser(fake: FakePlatinum, tmp_path: Path) -> None:
    seen: list[list[str]] = []

    def hook(argv: list[str]) -> Optional[dict[str, Any]]:
        if argv[:3] == ["/bin/sh", "-c", pia._EXEC_SCRIPT] and argv[8]:
            seen.append(argv)
            user = argv[8]
            if user == "ghost":
                return {"ok": True, "stderr": "runuser: user ghost does not exist\n", "exit_code": 1}
            if user == "bare":
                return {"ok": True, "stderr": f"{pia._CANNOT_RUN_AS}bare: the image has no runuser (util-linux)\n",
                        "exit_code": 125}
            return {"ok": True, "stdout": f"{user}\n", "exit_code": 0}
        return None

    async def main() -> None:
        env, _ = await _env(fake, tmp_path, user="agent")
        fake.exec_hook = hook
        assert (await env.exec(["whoami"], timeout=10)).stdout == "agent\n"  # the default user
        assert (await env.exec(["whoami"], user="other", timeout=10)).stdout == "other\n"
        assert len(seen) == 2
        r = await env.exec(["whoami"], user="root", timeout=10)  # root: no switch at all
        assert len(seen) == 2 and r.success
        r = await env.exec(["whoami"], user="ghost", timeout=10)
        assert not r.success and "ghost" in r.stderr
        with pytest.raises(SandboxUserUnsupportedError):
            await env.exec(["whoami"], user="bare", timeout=10)
        with pytest.raises(SandboxUserUnsupportedError):
            await env.exec(["whoami"], user="", timeout=10)

    run(main)


# ── files ────────────────────────────────────────────────────────────────


def test_files_round_trip_relative_to_the_working_directory(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        await env.write_file("dir/a.txt", "line\r\nnext")
        assert (tmp_path / "dir" / "a.txt").read_bytes() == b"line\r\nnext"
        assert await env.read_file("dir/a.txt") == "line\r\nnext"
        await env.write_file(str(tmp_path / "b.bin"), b"\xc3\x28")
        assert await env.read_file(str(tmp_path / "b.bin"), text=False) == b"\xc3\x28"
        with pytest.raises(UnicodeDecodeError):
            await env.read_file("b.bin")
        await env.write_file("empty", "")
        assert await env.read_file("empty") == ""

    run(main)


def test_file_errors_are_the_ones_inspect_expects(fake: FakePlatinum, tmp_path: Path) -> None:
    async def main() -> None:
        env, _ = await _env(fake, tmp_path)
        with pytest.raises(FileNotFoundError, match="missing"):
            await env.read_file("missing")
        with pytest.raises(IsADirectoryError, match="directory"):
            await env.read_file(str(tmp_path))
        with pytest.raises(IsADirectoryError):
            await env.read_file(".")
        with pytest.raises(IsADirectoryError):
            await env.write_file(str(tmp_path), "x")
        await env.write_file("big", "a" * 2048)
        with override_max_read_file_size(1024):
            with pytest.raises(OutputLimitExceededError, match="was exceeded"):
                await env.read_file("big")
        with pytest.raises(SandboxUserUnsupportedError):
            await env.read_file("big", user="")

    run(main)


def test_files_as_another_user_run_cat_as_that_user(fake: FakePlatinum, tmp_path: Path) -> None:
    (tmp_path / "secret").write_text("private")

    def hook(argv: list[str]) -> Optional[dict[str, Any]]:
        if argv[:3] != ["/bin/sh", "-c", pia._EXEC_SCRIPT] or argv[8] != "agent":
            return None
        command = argv[13:]
        if command[2] == pia._READ_AS_USER:
            path, most = command[4], int(command[5])
            if path.endswith("secret"):
                return {"ok": True, "stderr": f"head: cannot open '{path}' for reading: Permission denied\n",
                        "exit_code": 1}
            Path(argv[6]).write_bytes(Path(path).read_bytes()[:most])  # stdout went to the file root opened
            return {"ok": True, "exit_code": 0}
        if command[2] == pia._WRITE_AS_USER:
            if command[-1].endswith("secret"):
                return {"ok": True, "stderr": f"inspect-write: 1: cannot create {command[-1]}: Permission denied\n",
                        "exit_code": 2}
            Path(command[-1]).write_bytes(Path(argv[5]).read_bytes())
            Path(argv[5]).unlink()
            return {"ok": True, "exit_code": 0}
        return None

    async def main() -> None:
        env, _ = await _env(fake, tmp_path, user="agent")
        fake.exec_hook = hook
        await env.write_file("mine.txt", "hello")
        assert await env.read_file("mine.txt") == "hello"
        assert await env.read_file("mine.txt", text=False) == b"hello"
        with pytest.raises(PermissionError, match="secret"):
            await env.read_file("secret")
        with pytest.raises(PermissionError, match="secret"):
            await env.write_file("secret", "x")
        # root reads it through the filesystem API, with no user switch
        assert await env.read_file("secret", user="root") == "private"

    run(main)


def test_an_inspect_eval_runs_its_tools_in_the_sandbox(fake: FakePlatinum, tmp_path: Path) -> None:
    from inspect_ai import Task, eval
    from inspect_ai.dataset import Sample
    from inspect_ai.model import ModelOutput, get_model
    from inspect_ai.scorer import includes
    from inspect_ai.solver import generate, use_tools
    from inspect_ai.tool import bash

    model = get_model("mockllm/model", custom_outputs=[
        ModelOutput.for_tool_call("mockllm/model", "bash", {"command": "cat note.txt"}),
        ModelOutput.from_content("mockllm/model", "the note says platinum-42"),
    ])
    task = Task(
        dataset=[Sample(input="Read note.txt", target="platinum-42", files={"note.txt": "platinum-42\n"})],
        solver=[use_tools(bash()), generate()],
        scorer=includes(),
        sandbox=("platinum", PlatinumSandboxEnvironmentConfig(working_dir=str(tmp_path))),
    )
    log = eval(task, model=model, log_dir=str(tmp_path / "logs"), display="none")[0]
    assert log.status == "success", log.error
    sample = log.samples[0]
    tool_output = [m for m in sample.messages if m.role == "tool"][0]
    assert tool_output.text == "platinum-42\n"
    assert sample.scores["includes"].value == "C"
    assert (tmp_path / "note.txt").read_text() == "platinum-42\n"
    assert fake.live() == [] and len(fake.calls("POST", "/v1/sandboxes")) == 1


def test_importing_platinum_does_not_import_inspect_ai() -> None:
    code = "import sys, platinum; sys.exit(1 if 'inspect_ai' in sys.modules else 0)"
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0
