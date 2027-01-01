"""The Inspect AI sandbox provider (packages/sdk-py/platinum/inspect_ai.py), driven the way a user drives it: an
Inspect eval with sandbox="platinum" whose sample sandbox the provider creates, runs the agent's bash tool in, and
deletes. Before the agent runs, a solver drives the provider directly: exec with stdin, env and an exit code, a
timeout past one exec request (a managed process), a 2 s timeout, exec_remote (through Inspect's tools server,
which must outlive the call that starts it), a binary file round trip, a missing file.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its dependencies differ from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/inspect-ai
    /opt/giga-sdk/inspect-ai/bin/pip install --require-hashes -r verify/giga/requirements-inspect-ai.txt
(regenerate: printf "inspect-ai==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12 --python-platform
x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-inspect-ai.txt). GIGA_INSPECT_PY overrides the
interpreter. The flow (compat_inspect_ai_flow.py) runs under it with THIS checkout's packages/sdk-py first on
sys.path, so it tests the provider in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_inspect_ai_flow.py")


def inspect_python() -> str:
    return os.environ.get("GIGA_INSPECT_PY", "/opt/giga-sdk/inspect-ai/bin/python")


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
    """What the flow observed that a correct provider would not."""
    errs = []
    if r.get("status") != "success":
        errs.append(f"the eval did not succeed: {r.get('status')} {r.get('error')}")
    ex = r.get("exec") or {}
    if ex.get("returncode") != 3 or ex.get("stdout") != "from stdin\ninspect\n":
        errs.append(f"exec: wanted stdin and env echoed and exit 3, got {ex}")
    mg = r.get("managed") or {}
    if mg.get("returncode") != 4 or mg.get("stderr") != "managed\n":
        errs.append(f"managed process (120 s timeout): wanted 'managed' on stderr and exit 4, got {mg}")
    to = r.get("timeout") or {}
    if not to.get("raised") or to.get("reason") != "command" or not to.get("kept") or not 1.5 <= float(to.get("seconds") or 0) < 9:
        errs.append(f"a 2 s timeout on `sleep 10`: wanted SandboxTimeoutError (command) with the early output, got {to}")
    er = r.get("exec_remote") or {}
    if er.get("returncode") != 5 or er.get("stdout") != "remote\n":
        errs.append(f"exec_remote (Inspect's tools server, started in the background): wanted 'remote' and exit 5, got {er}")
    if r.get("binary_round_trip") is not True or r.get("missing") != "FileNotFoundError":
        errs.append(f"file operations: binary round trip {r.get('binary_round_trip')}, missing file {r.get('missing')}")
    tools = " ".join(r.get("tool_outputs") or [])
    if "giga-inspect" not in tools or "Linux" not in tools or r.get("score") != "C":
        errs.append(f"the agent's bash tool did not read the sample file in the sandbox: {tools[:200]!r}, score {r.get('score')}")
    if r.get("state_after_eval") not in ("not_found", "deleted"):
        errs.append(f"the sample's sandbox was not deleted after the eval (state {r.get('state_after_eval')!r})")
    return errs


@check("compat.inspect_ai_sandbox", "compat", kind="correctness", cost="light")
def inspect_ai_sandbox(ctx):
    """An Inspect eval (scripted model) with sandbox="platinum": exec with stdin/env, a managed-process timeout, a 2 s
    timeout, file round trips, and the agent's bash tool reading the sample's file; the sandbox is gone after."""
    py = inspect_python()
    if not os.path.exists(py):
        raise Skip(f"no Inspect AI venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the Inspect flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"Inspect flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("inspect_exec", result.get("exec_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; exec {result['exec_ms']} ms; eval {result['status']}, score {result['score']}")
