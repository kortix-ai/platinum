"""Platinum code executor for smolagents' ``CodeAgent``.

Run the Python a ``CodeAgent`` writes in a Platinum microVM instead of on your
machine::

    pip install "platinum-sdk[smolagents]"

    from smolagents import CodeAgent, InferenceClientModel
    from platinum.smolagents import PlatinumExecutor

    with CodeAgent(tools=[], model=InferenceClientModel(), executor=PlatinumExecutor()) as agent:
        agent.run("What is the 20th Fibonacci number?")      # PT_TOKEN / PT_API_URL

:class:`PlatinumExecutor` is a ``RemotePythonExecutor``, as the executors
smolagents ships for other sandboxes are. Following
huggingface/smolagents#2722, it is published here rather than in smolagents,
used through ``executor=``, and declared under the proposed
``smolagents.executors`` entry point for ``executor_type="platinum"``.

How it runs:

- The agent's code runs in a Python code context (``run_code`` with
  ``context``): one long-lived interpreter in the sandbox, so variables,
  imports and the agent's tools stay defined from one step to the next.
- ``final_answer(...)`` ends the run with its value, as in every remote
  executor. Any other exception is an ``AgentError`` the model sees, with the
  output printed before it and the traceback. A step that runs past
  ``timeout`` is interrupted, and the model is told so; the interpreter and
  its state survive. A failure of Platinum itself (no key, no network, the
  sandbox gone) is raised as it is, so the run stops.
- ``additional_imports`` and the packages tools need are installed with ``pip``
  when they are not importable already, so a standard library module is never
  sent to PyPI.
- :meth:`cleanup` (or leaving ``with CodeAgent(...)``) deletes the sandbox the
  executor created and leaves one you passed in.

``import platinum`` never imports this module or ``smolagents``.
"""

from __future__ import annotations

import base64
import io
import json
import uuid
from typing import Any, List, Optional, Sequence

try:  # smolagents ships no type information
    from smolagents.local_python_executor import CodeOutput  # type: ignore[import-untyped, unused-ignore]
    from smolagents.monitoring import AgentLogger, LogLevel  # type: ignore[import-untyped, unused-ignore]
    from smolagents.remote_executors import RemotePythonExecutor  # type: ignore[import-untyped, unused-ignore]
    from smolagents.utils import AgentError  # type: ignore[import-untyped, unused-ignore]
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.smolagents requires the optional `smolagents` dependency. "
        "Install it with: pip install 'platinum-sdk[smolagents]'"
    ) from _import_error

from . import ExecResult, NotFoundError, Platinum, PlatinumError, Sandbox

__all__ = ["DEFAULT_TIMEOUT", "PlatinumExecutor"]

#: Seconds one step of the agent's code may run before it is interrupted.
DEFAULT_TIMEOUT = 30
# A code-context call keeps this much of its deadline to interrupt the cell and
# report, and cannot wait past about 85 s (see docs/exec.md).
_CONTEXT_GRACE_S = 6
_MAX_TIMEOUT = 75
# The largest cell a code context takes in one request; a larger one goes through a file.
_CELL_MAX_BYTES = 60 * 1024
_INSTALL_TIMEOUT_MS = 15 * 60 * 1000
_IMAGE_BUILD_WAIT_MS = 15 * 60 * 1000  # an inline image is built on its first use
# Runs a cell from a file the way the context runs one it is sent: the last
# expression's value is the result. The file is removed before it runs.
_FILE_CELL = """\
import ast as __pt_ast, os as __pt_os
with open({path!r}) as __pt_file:
    __pt_source = __pt_file.read()
__pt_os.unlink({path!r})
__pt_tree = __pt_ast.parse(__pt_source, "<cell>", "exec")
__pt_last = __pt_tree.body.pop() if __pt_tree.body and isinstance(__pt_tree.body[-1], __pt_ast.Expr) else None
exec(compile(__pt_tree, "<cell>", "exec"))
eval(compile(__pt_ast.Expression(__pt_last.value), "<cell>", "eval")) if __pt_last is not None else None
"""
# Prints, as JSON, which of the given modules the sandbox's python3 cannot import.
_MISSING_MODULES = (
    "import importlib.util, json, sys\n"
    "missing = []\n"
    "for name in sys.argv[1:]:\n"
    "    try:\n"
    "        found = importlib.util.find_spec(name) is not None\n"
    "    except (ImportError, ValueError):\n"
    "        found = False\n"
    "    if not found:\n"
    "        missing.append(name)\n"
    "print(json.dumps(missing))\n"
)
# Import names whose PyPI package has another name.
_PACKAGE_NAMES = {"PIL": "pillow", "cv2": "opencv-python-headless", "sklearn": "scikit-learn", "yaml": "pyyaml",
                  "bs4": "beautifulsoup4", "dateutil": "python-dateutil"}
_IMPORT_NAMES = {package: module for module, package in _PACKAGE_NAMES.items()}


class PlatinumExecutor(RemotePythonExecutor):  # type: ignore[misc, unused-ignore]
    """Runs a ``CodeAgent``'s Python in a Platinum sandbox.

    Args:
        additional_imports: Modules the agent may import; the ones the sandbox
            cannot import yet are installed with ``pip`` at start.
        logger: The agent's logger. A new ``AgentLogger`` when omitted.
        allow_pickle: Accept a pickled final answer (see ``RemotePythonExecutor``).
            Off by default: only JSON-safe values come back.
        sandbox: A running :class:`platinum.Sandbox` to use. :meth:`cleanup`
            leaves it alone. Otherwise the executor creates one, and deletes it.
        client: A :class:`platinum.Platinum` to create the sandbox with.
            Otherwise one is opened from ``token``/``api_url`` (default:
            ``PT_TOKEN``/``PT_API_URL``) and closed by :meth:`cleanup`.
        template: What the sandbox boots from (``pt-base``: Debian, Python 3.12, pip).
            Pass ``image=`` (a :class:`platinum.Template`) instead to build one inline.
            smolagents' tool code imports ``numpy`` and ``PIL``, which are
            installed at start when missing; a sandbox without internet access
            needs a template or image that has them.
        timeout: Seconds one step may run, up to 75.
        context: The name of the code context the agent's code runs in.
        **create_options: Passed to ``Platinum.sandboxes.create`` as they are
            (``cpu``, ``ram_mb``, ``region``, ``env``, ``secrets``,
            ``allow_internet_access``, ``ttl_seconds``, ...).
    """

    def __init__(
        self,
        additional_imports: Optional[Sequence[str]] = None,
        logger: Optional[AgentLogger] = None,
        allow_pickle: bool = False,
        *,
        sandbox: Optional[Sandbox] = None,
        client: Optional[Platinum] = None,
        token: Optional[str] = None,
        api_url: Optional[str] = None,
        template: Optional[str] = "pt-base",
        timeout: float = DEFAULT_TIMEOUT,
        context: str = "smolagents",
        **create_options: Any,
    ) -> None:
        if not 0 < timeout <= _MAX_TIMEOUT:
            raise ValueError(f"timeout must be between 0 and {_MAX_TIMEOUT} seconds, got {timeout}")
        if client is not None and (token is not None or api_url is not None):
            raise ValueError("pass either client= or token=/api_url=, not both")
        if sandbox is not None and (client is not None or token is not None or api_url is not None or create_options):
            raise ValueError("sandbox= is used as it is: it takes no client, token, api_url or create options")
        super().__init__(list(additional_imports or []), logger or AgentLogger(level=LogLevel.INFO), allow_pickle)
        self.timeout = timeout
        self.context = context
        self._owned_client: Optional[Platinum] = None
        self._owns_sandbox = False
        self._context_started = False
        # What send_tools and send_variables ran, replayed if the interpreter restarts.
        self._setup: List[str] = []
        if sandbox is None:
            platinum = client
            if platinum is None:
                platinum = self._owned_client = Platinum(token=token, api_url=api_url)
            if create_options.get("image") is not None:
                template = None  # one or the other
                create_options.setdefault("wait_timeout_ms", _IMAGE_BUILD_WAIT_MS)
            try:
                sandbox = platinum.sandboxes.create(
                    template=template, name=f"smolagents-{uuid.uuid4().hex[:12]}", wait_for_running=True,
                    **create_options,
                )
            except BaseException:
                self._close_client()
                raise
            self._owns_sandbox = True
        self.sandbox: Sandbox = sandbox
        try:
            self.installed_packages = self.install_packages(self.additional_imports)
        except BaseException:
            self.cleanup()
            raise
        self.logger.log(f"Platinum sandbox {self.sandbox.id} is running", level=LogLevel.INFO)

    # ── the RemotePythonExecutor contract ─────────────────────────────────

    def run_code_raise_errors(self, code: str) -> CodeOutput:
        """Run ``code`` in the sandbox's code context and return its output.

        Raises:
            AgentError: The code raised, or ran past ``timeout``.
            PlatinumError: Platinum could not run it (the run should stop).
        """
        result = self._run_cell(code)
        if result.context_started and self._context_started:
            # The interpreter restarted (the sandbox booted cold, or the code killed it): the code
            # above ran without the tools and variables. Put them back and say so.
            self._restart_context()
            raise AgentError(
                "The Python interpreter in the sandbox restarted, so variables from earlier steps are gone. "
                "The tools are defined again. Run the code again.",
                self.logger,
            )
        self._context_started = True
        logs = result.stdout
        if result.stderr:
            logs = logs + ("" if not logs or logs.endswith("\n") else "\n") + result.stderr
        exception = result.exception
        if exception and exception.get("name") == "ContextLost":
            # The code ended the interpreter (os._exit, a crash, out of memory). The next cell
            # starts a fresh one: put the tools and variables back now, and say what was lost.
            self._restart_context()
            raise AgentError(
                f"{logs}\nThe Python interpreter exited while running this code, so variables from earlier "
                "steps are gone. The tools are defined again.",
                self.logger,
            )
        if exception and exception.get("name") == "ContextBusy":
            # An earlier step ignored its interrupt and still runs, so this one never started. Stop it.
            self._restart_context()
            raise AgentError(
                "An earlier step was still running, so this code did not run. The Python interpreter was "
                "restarted: variables from earlier steps are gone, and the tools are defined again. "
                "Run the code again.",
                self.logger,
            )
        if result.timed_out:
            raise AgentError(
                f"{logs}\nCode execution exceeded the maximum execution time of {self.timeout:g} seconds "
                "and was interrupted.",
                self.logger,
            )
        if exception:
            if exception.get("name") == RemotePythonExecutor.FINAL_ANSWER_EXCEPTION:
                answer = self._deserialize_final_answer(exception.get("value", ""), self.allow_pickle)
                return CodeOutput(output=answer, logs=logs, is_final_answer=True)
            raise AgentError(
                f"{logs}\nExecuting code yielded an error:\n{exception.get('name', '')}\n"
                f"{exception.get('value', '')}\n{exception.get('traceback', '')}",
                self.logger,
            )
        return CodeOutput(output=_main_result(result.results), logs=logs, is_final_answer=False)

    def send_tools(self, tools: dict[str, Any]) -> None:
        self._recording = True
        try:
            super().send_tools(tools)
        finally:
            self._recording = False

    def send_variables(self, variables: dict[str, Any]) -> None:
        self._recording = True
        try:
            super().send_variables(variables)
        finally:
            self._recording = False

    def install_packages(self, additional_imports: List[str]) -> List[str]:
        """``pip install`` what the sandbox cannot import yet. Raises
        ``AgentError`` when pip fails, with its output."""
        # Both import names (additional_imports) and package names (tool requirements) arrive here.
        names = {name.split(".")[0] for name in additional_imports if name and name != "*"} - {"smolagents"}
        modules = sorted({_IMPORT_NAMES.get(name, name) for name in names})
        packages = sorted({_PACKAGE_NAMES.get(m, m) for m in self._missing_modules(modules)})
        if packages:
            self.logger.log(f"Installing {', '.join(packages)} in the sandbox", level=LogLevel.INFO)
            process = self.sandbox.process.start(
                ["python3", "-m", "pip", "install", "--quiet", "--disable-pip-version-check", *packages],
                timeout_ms=_INSTALL_TIMEOUT_MS,
            )
            process = process.wait(timeout_ms=_INSTALL_TIMEOUT_MS + 60_000)
            if process.exit_code != 0:
                logs = process.logs()
                output = "".join(o if isinstance(o, str) else o.decode("utf-8", errors="replace")
                                 for o in (logs.stdout, logs.stderr))
                raise AgentError(
                    f"pip install {' '.join(packages)} failed (exit {process.exit_code}):\n{output}",
                    self.logger,
                )
            if self._context_started:  # a running interpreter has to look again
                self.sandbox.run_code("import importlib\nimportlib.invalidate_caches()", context=self.context)
        return list(additional_imports)

    def cleanup(self) -> None:
        """Delete the sandbox if this executor created it, and close the client
        it opened. Safe to call more than once."""
        try:
            if self._owns_sandbox and getattr(self, "sandbox", None) is not None:
                self.logger.log(f"Deleting Platinum sandbox {self.sandbox.id}", level=LogLevel.INFO)
                try:
                    self.sandbox.delete()
                except NotFoundError:
                    pass
                self._owns_sandbox = False
        finally:
            self._close_client()

    def delete(self) -> None:
        self.cleanup()

    # ── internals ─────────────────────────────────────────────────────────

    _recording = False

    def _run_cell(self, code: str) -> ExecResult:
        if self._recording:
            self._setup.append(code)
        timeout_ms = int((self.timeout + _CONTEXT_GRACE_S) * 1000)
        reset = not self._context_started
        if len(code.encode("utf-8")) > _CELL_MAX_BYTES:
            path = f"/tmp/.smolagents-cell-{uuid.uuid4().hex}.py"
            self.sandbox.files.write(path, code.encode("utf-8"))
            code = _FILE_CELL.format(path=path)
        return self.sandbox.run_code(code, timeout_ms=timeout_ms, context=self.context, reset=reset)

    def _restart_context(self) -> None:
        """A fresh interpreter, with what send_tools and send_variables ran replayed in it."""
        if self._setup:
            self._replay_setup()  # its first cell resets the context
        else:
            self.sandbox.run_code("pass", timeout_ms=int((self.timeout + _CONTEXT_GRACE_S) * 1000),
                                  context=self.context, reset=True)
            self._context_started = True

    def _replay_setup(self) -> None:
        """Run what send_tools and send_variables ran, in a fresh interpreter.
        With nothing to replay, the next cell starts the interpreter itself."""
        recording, self._recording = self._recording, False
        self._context_started = False
        try:
            for code in list(self._setup):
                self._replay_one(code)
                self._context_started = True
        finally:
            self._recording = recording

    def _replay_one(self, code: str) -> None:
        result = self._run_cell(code)
        if result.exception:
            raise PlatinumError(0, result.exception,
                                f"restoring the agent's tools after an interpreter restart failed: "
                                f"{result.exception.get('name')}: {result.exception.get('value')}",
                                "context_restore_failed")

    def _missing_modules(self, modules: List[str]) -> List[str]:
        if not modules:
            return []
        result = self.sandbox.exec(["python3", "-c", _MISSING_MODULES, *modules], timeout_ms=60_000)
        if result.exit_code != 0:
            raise PlatinumError(0, result, f"checking the sandbox's Python modules failed: {result.stderr}",
                                "module_check_failed")
        missing = json.loads(result.stdout.strip() or "[]")
        return [str(m) for m in missing]

    def _close_client(self) -> None:
        if self._owned_client is not None:
            self._owned_client.close()
            self._owned_client = None


def _main_result(results: Optional[List[dict[str, str]]]) -> Any:
    """The value of the cell's last expression, as the remote executors return it:
    its text form, or a PIL image when the value is one. Figures the cell left
    open come first in ``results`` and are not the value; with no value, None."""
    if not results:
        return None
    plain = [i for i, item in enumerate(results) if item.get("type") == "text/plain"]
    if not plain:
        return None
    last = plain[-1]
    text = results[last].get("data")
    if isinstance(text, str) and text.startswith("<PIL."):
        # The value's own PNG sits in its bundle, just before its text form.
        for item in reversed(results[:last]):
            if item.get("type") == "image/png":
                try:
                    import PIL.Image

                    return PIL.Image.open(io.BytesIO(base64.b64decode(item["data"])))
                except Exception:
                    break
    return text
