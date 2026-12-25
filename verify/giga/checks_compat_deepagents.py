"""The LangChain Deep Agents sandbox backend (packages/sdk-py/platinum/deepagents.py), driven the way a user drives
it: execute (exit code, timeout), upload/download, and a Deep Agents agent whose tools run on the target.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its dependencies differ from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/deepagents
    /opt/giga-sdk/deepagents/bin/pip install --require-hashes -r verify/giga/requirements-deepagents.txt
(regenerate: printf "deepagents==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12 --python-platform
x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-deepagents.txt). GIGA_DEEPAGENTS_PY overrides
the interpreter. The flow (compat_deepagents_flow.py) runs under it with THIS checkout's packages/sdk-py
first on sys.path, so it tests the provider in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_deepagents_flow.py")


def deepagents_python() -> str:
    return os.environ.get("GIGA_DEEPAGENTS_PY", "/opt/giga-sdk/deepagents/bin/python")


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
    ex = r.get("execute") or {}
    if ex.get("exit_code") != 3 or "hello" not in (ex.get("output") or ""):
        errs.append(f"execute: wanted 'hello' and exit 3, got {ex}")
    to = r.get("timeout") or {}
    if to.get("exit_code") != 124 or not to.get("kept") or not 1.5 <= float(to.get("seconds") or 0) < 9:
        errs.append(f"a 2 s timeout on `sleep 10`: wanted exit 124 with the early output kept, got {to}")
    f = r.get("files") or {}
    if f.get("upload_error") is not None or f.get("content") != "giga-da\n" or f.get("missing") != "file_not_found":
        errs.append(f"upload/download: got {f}")
    tools = " ".join(r.get("agent_tool_outputs") or [])
    if "hi from deep agents" not in tools:
        errs.append(f"the agent's execute tool did not print the file it wrote: {tools[:200]!r}")
    return errs


@check("compat.deepagents_backend", "compat", kind="correctness", cost="light")
def deepagents_backend(ctx):
    """execute with an exit code and a 2 s timeout, upload/download, and a Deep Agents agent (scripted model) whose
    write_file and execute tools run in a Platinum sandbox."""
    py = deepagents_python()
    if not os.path.exists(py):
        raise Skip(f"no Deep Agents venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the provider flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"provider flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("deepagents_execute", result.get("execute_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; execute {result['execute_ms']} ms; {len(result.get('agent_tool_outputs') or [])} agent tool outputs")


CLI_FLOW = os.path.join(HERE, "compat_deepagents_cli_flow.py")


def cli_flow_errors(r: dict, run_id: str) -> list[str]:
    """What the CLI provider flow observed that a correct provider would not."""
    errs = []
    ex = r.get("execute") or {}
    if ex.get("exit_code") != 3 or ex.get("output") != f"{r.get('workdir')}\n":
        errs.append(f"execute: wanted the CLI working directory {r.get('workdir')!r} and exit 3, got {ex}")
    at = r.get("attached") or {}
    if not at.get("same_id") or at.get("output") != f"{run_id}\n":
        errs.append(f"an attach by sandbox id did not reach the same sandbox: {at}")
    if r.get("state_after_delete") not in ("not_found", "deleted"):
        errs.append(f"delete did not delete the sandbox (state {r.get('state_after_delete')!r})")
    return errs


@check("compat.deepagents_cli_provider", "compat", kind="correctness", cost="light")
def deepagents_cli_provider(ctx):
    """The Deep Agents CLI provider (`dcode --sandbox platinum`): get_or_create with params, execute in the CLI
    working directory, attach by sandbox id, delete."""
    py = deepagents_python()
    if not os.path.exists(py):
        raise Skip(f"no Deep Agents venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", CLI_FLOW], env=env, capture_output=True, text=True, timeout=300)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the CLI provider flow ran past 300 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"CLI provider flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("deepagents_cli_execute", result.get("execute_ms", 0))
    errs = cli_flow_errors(result, ctx.run_id)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; create {result['create_ms']} ms; execute {result['execute_ms']} ms")
