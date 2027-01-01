"""The Pydantic AI workspace backend (packages/sdk-py/platinum/pydantic_ai.py), driven the way a user drives it:
commands (exit code, env, a managed process, a timeout), file operations, and a Pydantic AI agent whose Pydantic AI
Harness tools run on the target.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its dependencies differ from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/pydantic-ai
    /opt/giga-sdk/pydantic-ai/bin/pip install --require-hashes -r verify/giga/requirements-pydantic-ai.txt
(regenerate: printf "pydantic-ai-harness==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12
--python-platform x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-pydantic-ai.txt; the harness
pins pydantic-ai-slim, which is all the backend itself needs). GIGA_PYDANTIC_AI_PY overrides the interpreter. The
flow (compat_pydantic_ai_flow.py) runs under it with THIS checkout's packages/sdk-py first on sys.path, so it tests
the backend in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_pydantic_ai_flow.py")


def pydantic_ai_python() -> str:
    return os.environ.get("GIGA_PYDANTIC_AI_PY", "/opt/giga-sdk/pydantic-ai/bin/python")


def parse_flow(stdout: str) -> tuple[list[str], dict | None]:
    """(sandbox ids the flow created, its RESULT object or None)."""
    created, result = [], None
    for line in stdout.splitlines():
        if line.startswith("CREATED "):
            created.append(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    return created, result


def flow_errors(r: dict) -> list[str]:
    """What the flow observed that a correct backend would not."""
    errs = []
    wd = r.get("working_dir")
    if not isinstance(wd, str) or not wd.startswith("/"):
        errs.append(f"working_dir: wanted an absolute path (`pwd -P` in /workspace), got {wd!r}")
    ex = r.get("execute") or {}
    if ex.get("exit_code") != 3 or ex.get("stdout") != "hello pydantic-ai x1\n":
        errs.append(f"execute: wanted 'hello pydantic-ai x1' (sandbox env + per-command env) and exit 3, got {ex}")
    mg = r.get("managed") or {}
    if mg.get("exit_code") != 4 or mg.get("stderr") != "managed x2\n":
        errs.append(f"managed process: wanted 'managed x2' on stderr and exit 4, got {mg}")
    to = r.get("timeout") or {}
    if not to.get("raised") or not to.get("kept") or not 1.5 <= float(to.get("seconds") or 0) < 9:
        errs.append(f"a 2 s timeout on `sleep 10`: wanted WorkspaceTimeoutError with the early output kept, got {to}")
    f = r.get("files") or {}
    if (f.get("content") != "giga-pai\n" or f.get("size") != 9 or f.get("listing") != ["a.txt"]
            or f.get("missing") != "FileNotFoundError"):
        errs.append(f"file operations: got {f}")
    tools = " ".join(r.get("agent_tool_outputs") or [])
    if "hi from pydantic ai" not in tools or not r.get("agent_same_sandbox"):
        errs.append(f"the agent's run_command tool did not run the file it wrote in the same sandbox: {tools[:200]!r}")
    return errs


@check("compat.pydantic_ai_backend", "compat", kind="correctness", cost="light")
def pydantic_ai_backend(ctx):
    """Commands (exit code, env, a managed process, a 2 s timeout), file operations, and a Pydantic AI agent (scripted
    model) whose harness FileSystem and Shell tools run in a Platinum sandbox, attached by its workspace ref."""
    py = pydantic_ai_python()
    if not os.path.exists(py):
        raise Skip(f"no Pydantic AI venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the backend flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"backend flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("pydantic_ai_execute", result.get("execute_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; execute {result['execute_ms']} ms; {len(result.get('agent_tool_outputs') or [])} agent tool outputs")
