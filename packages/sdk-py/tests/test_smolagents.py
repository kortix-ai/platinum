"""Offline tests for platinum.smolagents, the smolagents code executor.

Every request goes to FakePlatinum through httpx.MockTransport. Its code
context is an in-process interpreter with the API's semantics (one namespace
per context, the last expression's value as the result, any exception as
``{name, value, traceback}``), and its exec and filesystem API use this
machine. Skipped when smolagents is not installed.
"""

from __future__ import annotations

import ast
import contextlib
import io
import json
import subprocess
import sys
import traceback
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

pytest.importorskip("smolagents")

from smolagents import CodeAgent, Model  # noqa: E402
from smolagents.default_tools import FinalAnswerTool  # noqa: E402
from smolagents.models import ChatMessage, MessageRole  # noqa: E402
from smolagents.monitoring import AgentLogger, LogLevel  # noqa: E402
from smolagents.utils import AgentError  # noqa: E402

import platinum.smolagents as psa  # noqa: E402
from platinum import Platinum  # noqa: E402
from platinum.smolagents import PlatinumExecutor  # noqa: E402

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"


class FakePlatinum:
    def __init__(self) -> None:
        self.sandboxes: dict[str, str] = {}
        self.contexts: dict[str, dict[str, Any]] = {}
        self.requests: list[tuple[str, str, Any]] = []
        self.cells: list[dict[str, Any]] = []
        #: pip's exit code, and the packages each install asked for.
        self.pip_exit = 0
        self.installs: list[list[str]] = []
        #: cell -> a reply to answer instead of running it.
        self.cell_hook: Optional[Callable[[str], Optional[dict[str, Any]]]] = None
        self.created: dict[str, Any] = {}
        self._n = 0

    def client(self) -> Platinum:
        return Platinum(token="tok", api_url="http://pt.test", transport=httpx.MockTransport(self.handler), retries=0)

    def live(self) -> list[str]:
        return [sid for sid, state in self.sandboxes.items() if state != "deleted"]

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = urlsplit(str(request.url))
        body: Any = None
        if request.content and request.headers.get("content-type", "").startswith("application/json"):
            body = json.loads(request.content)
        self.requests.append((request.method, url.path, body))
        rest = url.path.strip("/").split("/")[2:]
        if not rest:
            self._n += 1
            sid = f"sbx_{self._n:04d}"
            self.sandboxes[sid] = "running"
            self.created = body
            return httpx.Response(201, json={"id": sid, "state": "running", "name": body.get("name")})
        sid, op = rest[0], (rest[1] if len(rest) > 1 else "")
        if self.sandboxes.get(sid, "deleted") == "deleted":
            return httpx.Response(404, json={"code": "sandbox_not_found", "error": "sandbox not found"})
        if not op and request.method == "DELETE":
            self.sandboxes[sid] = "deleted"
            return httpx.Response(200, json={"ok": True})
        if op == "exec":  # the module check: run it with this interpreter
            argv = [sys.executable if a == "python3" else a for a in body["cmd"]]
            proc = subprocess.run(argv, capture_output=True, text=True)
            return httpx.Response(200, json={"result": {"ok": True, "stdout": proc.stdout, "stderr": proc.stderr,
                                                        "exit_code": proc.returncode}})
        if op == "processes":
            if len(rest) == 2:
                self.installs.append(body["cmd"][body["cmd"].index("--disable-pip-version-check") + 1:])
                return httpx.Response(200, json={"handle": "proc_1", "pid": 1, "running": True})
            if rest[3:] == ["logs"]:
                return httpx.Response(200, json={"stdout": "", "stderr": "ERROR: No matching distribution\n",
                                                 "stdout_offset": 0, "stderr_offset": 0})
            return httpx.Response(200, json={"handle": "proc_1", "pid": 1, "running": False, "exit_code": self.pip_exit})
        if op == "files":
            Path(parse_qs(url.query)["path"][0]).write_bytes(request.content)
            return httpx.Response(200, json={"ok": True})
        if op == "run-code":
            return httpx.Response(200, json=self.run_cell(body))
        raise AssertionError(f"unhandled route {request.method} {url.path}")

    def run_cell(self, body: dict[str, Any]) -> dict[str, Any]:
        self.cells.append(body)
        name, code = body["context"], body["code"]
        hooked = self.cell_hook(code) if self.cell_hook else None
        started = body.get("reset", False) or name not in self.contexts
        if started:
            self.contexts[name] = {"__name__": "__main__"}
        if hooked is not None:
            return {"stdout": "", "stderr": "", "results": [], "exception": None, "context_started": started, **hooked}
        ns = self.contexts[name]
        out, err, results, error = io.StringIO(), io.StringIO(), [], None
        try:
            tree = ast.parse(code, "<cell>", "exec")
            last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                exec(compile(tree, "<cell>", "exec"), ns)
                if last is not None:
                    value = eval(compile(ast.Expression(last.value), "<cell>", "eval"), ns)
                    if value is not None:
                        results.append({"type": "text/plain", "data": repr(value)})
        except BaseException as e:  # noqa: BLE001 - FinalAnswerException is a BaseException
            error = {"name": type(e).__name__, "value": str(e), "traceback": "".join(traceback.format_exception(e))}
        return {"stdout": out.getvalue(), "stderr": err.getvalue(), "results": results, "exception": error,
                "context_started": started, "exit_code": 1 if error else 0}


def quiet() -> AgentLogger:
    return AgentLogger(level=LogLevel.OFF)


@pytest.fixture
def fake() -> FakePlatinum:
    return FakePlatinum()


def executor(fake: FakePlatinum, **kwargs: Any) -> PlatinumExecutor:
    return PlatinumExecutor(logger=quiet(), client=fake.client(), **kwargs)


def test_the_executor_is_declared_for_executor_type() -> None:
    import tomllib

    entry_points = tomllib.loads(PYPROJECT.read_text())["project"]["entry-points"]
    assert entry_points["smolagents.executors"] == {"platinum": "platinum.smolagents:PlatinumExecutor"}


def test_state_persists_and_values_come_back(fake: FakePlatinum) -> None:
    ex = executor(fake, cpu=2)
    assert fake.created["template"] == "pt-base" and fake.created["cpu"] == 2
    assert fake.created["name"].startswith("smolagents-")
    ex.send_variables({"x": 3})
    assert ex("y = x * 2\ny").output == "6"
    out = ex("print('hi')\ny + 1")
    assert (out.output, out.logs, out.is_final_answer) == ("7", "hi\n", False)
    assert ex("z = 1").output is None
    # the first cell starts the context fresh; later ones keep it
    assert [c.get("reset", False) for c in fake.cells] == [True, False, False, False]
    assert {c["context"] for c in fake.cells} == {"smolagents"}
    assert fake.cells[0]["timeout_ms"] == (psa.DEFAULT_TIMEOUT + psa._CONTEXT_GRACE_S) * 1000


def test_final_answer_ends_the_run_with_its_value(fake: FakePlatinum) -> None:
    ex = executor(fake)
    ex.send_tools({"final_answer": FinalAnswerTool()})
    out = ex("print('done')\nfinal_answer({'answer': [1, 2]})")
    assert (out.output, out.logs, out.is_final_answer) == ({"answer": [1, 2]}, "done\n", True)


def test_errors_and_timeouts_reach_the_model_and_platinum_failures_do_not(fake: FakePlatinum) -> None:
    ex = executor(fake)
    with pytest.raises(AgentError, match="ZeroDivisionError"):
        ex("print('before')\n1/0")
    fake.cell_hook = lambda code: {"timed_out": True, "exception": {"name": "KeyboardInterrupt", "value": "",
                                                                    "traceback": ""}} if "sleep" in code else None
    with pytest.raises(AgentError, match="maximum execution time of 30 seconds"):
        ex("import time\ntime.sleep(100)")
    fake.sandboxes[ex.sandbox.id] = "deleted"
    with pytest.raises(Exception) as e:
        ex("1")
    assert not isinstance(e.value, AgentError)


def test_a_restarted_interpreter_gets_its_tools_back(fake: FakePlatinum) -> None:
    ex = executor(fake)
    ex.send_tools({"final_answer": FinalAnswerTool()})
    ex.send_variables({"x": 3})
    ex("y = 1")
    fake.contexts.clear()  # a cold boot: the interpreter is gone
    with pytest.raises(AgentError, match="restarted"):
        ex("y")
    assert fake.contexts["smolagents"]["x"] == 3 and "final_answer" in fake.contexts["smolagents"]
    assert "y" not in fake.contexts["smolagents"]
    assert ex("x + 1").output == "4"
    fake.cell_hook = lambda code: ({"exception": {"name": "ContextLost", "value": "exited", "traceback": ""}}
                                   if "os._exit" in code else None)
    with pytest.raises(AgentError, match="exited while running"):
        ex("import os\nos._exit(1)")
    fake.cell_hook = None
    assert ex("x").output == "3"


def test_a_step_still_running_is_stopped_and_the_tools_come_back(fake: FakePlatinum) -> None:
    ex = executor(fake)
    ex.send_tools({"final_answer": FinalAnswerTool()})
    ex("x = 1")
    fake.cell_hook = lambda code: ({"timed_out": True, "exception": {"name": "ContextBusy", "value": "busy",
                                                                     "traceback": ""}} if "busy" in code else None)
    with pytest.raises(AgentError, match="did not run"):
        ex("print('busy')")
    fake.cell_hook = None
    assert any(c.get("reset") for c in fake.cells[-3:])  # the stuck interpreter was replaced
    assert "final_answer" in fake.contexts["smolagents"] and "x" not in fake.contexts["smolagents"]


def test_the_value_is_the_last_expression_not_a_figure(fake: FakePlatinum) -> None:
    import base64
    import io as _io

    import PIL.Image

    buf = _io.BytesIO()
    PIL.Image.new("RGB", (2, 2)).save(buf, format="PNG")
    png = base64.b64encode(buf.getvalue()).decode()
    figure = {"type": "image/png", "data": png}
    ex = executor(fake)
    replies = {
        "a": [figure, {"type": "text/plain", "data": "3"}],
        "b": [figure, {"type": "image/png", "data": png}, {"type": "text/plain", "data": "<PIL.Image.Image ...>"}],
        "c": [figure],
    }
    fake.cell_hook = lambda code: {"results": replies[code]} if code in replies else None
    assert ex("a").output == "3"
    assert isinstance(ex("b").output, PIL.Image.Image)
    assert ex("c").output is None


def test_a_cell_over_the_context_limit_goes_through_a_file(fake: FakePlatinum) -> None:
    ex = executor(fake)
    big = "s = " + repr("a" * 100_000) + "\nlen(s)"
    assert ex(big).output == "100000"
    assert len(fake.cells[-1]["code"]) < 2000
    assert not list(Path("/tmp").glob(".smolagents-cell-*.py"))


def test_only_what_the_sandbox_cannot_import_is_installed(fake: FakePlatinum) -> None:
    ex = executor(fake, additional_imports=["json", "statistics", "numpy.linalg", "definitely_missing_mod_xyz", "*"])
    assert fake.installs == [["definitely_missing_mod_xyz"]]
    assert ex.installed_packages == ["json", "statistics", "numpy.linalg", "definitely_missing_mod_xyz", "*"]
    # A package name (tool requirements) is checked by its import name: pillow is importable as PIL.
    ex.install_packages(["pillow"])
    assert len(fake.installs) == 1
    fake.pip_exit = 1
    with pytest.raises(AgentError, match="pip install another_missing_mod_xyz failed"):
        ex.install_packages(["another_missing_mod_xyz"])


def test_an_inline_image_replaces_the_template(fake: FakePlatinum) -> None:
    from platinum import Template

    executor(fake, image=Template.from_image("python:3.12-slim").pip_install(["numpy", "pillow"]),
             allow_internet_access=False)
    assert "template" not in fake.created and fake.created["image"]["base_image"] == "python:3.12-slim"
    assert fake.created["allow_internet_access"] is False


def test_cleanup_deletes_only_a_sandbox_it_made(fake: FakePlatinum) -> None:
    ex = executor(fake)
    ex.cleanup()
    ex.cleanup()
    assert fake.live() == []
    client = fake.client()
    mine = client.sandboxes.create(template="pt-base")
    PlatinumExecutor(logger=quiet(), sandbox=mine).cleanup()
    assert fake.live() == [mine.id]
    with pytest.raises(ValueError):
        PlatinumExecutor(logger=quiet(), sandbox=mine, cpu=2)
    with pytest.raises(ValueError):
        PlatinumExecutor(logger=quiet(), client=client, timeout=120)


class ScriptedModel(Model):
    def generate(self, messages: Any, stop_sequences: Any = None, **kwargs: Any) -> ChatMessage:
        if "step_two" not in str(messages):
            return ChatMessage(role=MessageRole.ASSISTANT,
                               content="Thought: compute. step_two\n<code>\nimport math\nn = math.factorial(10)\nprint(n)\n</code>")
        return ChatMessage(role=MessageRole.ASSISTANT, content="Thought: done.\n<code>\nfinal_answer(n)\n</code>")


def test_a_code_agent_runs_its_code_in_the_sandbox(fake: FakePlatinum) -> None:
    with CodeAgent(tools=[], model=ScriptedModel(), executor=executor(fake), verbosity_level=LogLevel.OFF) as agent:
        assert agent.run("What is 10!?") == 3628800
        assert fake.contexts["smolagents"]["n"] == 3628800
    assert fake.live() == []


def test_importing_platinum_does_not_import_smolagents() -> None:
    code = "import sys, platinum; sys.exit(1 if 'smolagents' in sys.modules else 0)"
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0
