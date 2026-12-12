"""The Google ADK integration (packages/sdk-py/platinum/adk.py), driven the way a user drives it: PlatinumEnvironment
(commands: exit code, env, a managed process, a timeout; file operations), and an ADK agent whose PlatinumPlugin tools
and ADK EnvironmentToolset run on the target, with the plugin registered on the App so closing the runner deletes the
sandbox.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its dependencies differ from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/adk
    /opt/giga-sdk/adk/bin/pip install --require-hashes -r verify/giga/requirements-adk.txt
(regenerate: printf "google-adk==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12
--python-platform x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-adk.txt). GIGA_ADK_PY overrides
the interpreter. The flow (compat_adk_flow.py) runs under it with THIS checkout's packages/sdk-py first on sys.path,
so it tests the integration in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_adk_flow.py")
AGENT_TOOLS = ["write_file_to_platinum", "execute_code_in_platinum", "Execute", "list_files_in_platinum"]


def adk_python() -> str:
    return os.environ.get("GIGA_ADK_PY", "/opt/giga-sdk/adk/bin/python")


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
    """What the flow observed that a correct integration would not."""
    errs = []
    ex = r.get("execute") or {}
    if ex.get("exit_code") != 3 or ex.get("stdout") != "hello adk /workspace\n":
        errs.append(f"execute: wanted 'hello adk /workspace' (sandbox env, working dir) and exit 3, got {ex}")
    mg = r.get("managed") or {}
    if mg.get("exit_code") != 4 or mg.get("stderr") != "managed\n":
        errs.append(f"managed process: wanted 'managed' on stderr and exit 4, got {mg}")
    to = r.get("timeout") or {}
    if (not to.get("timed_out") or to.get("exit_code") != 124 or not to.get("kept")
            or not 1.5 <= float(to.get("seconds") or 0) < 9):
        errs.append(f"a 2 s timeout on `sleep 10`: wanted timed_out, exit 124 and the early output kept, got {to}")
    f = r.get("files") or {}
    if (f.get("content") != "giga-adk\n" or f.get("listing") != ["a.txt"]
            or f.get("missing") != "FileNotFoundError"):
        errs.append(f"file operations: got {f}")
    calls = r.get("agent_calls") or []
    names = [c.get("name") for c in calls]
    outputs = " ".join(json.dumps(c.get("response")) for c in calls)
    if names != AGENT_TOOLS or any((c.get("response") or {}).get("status") != "ok" for c in calls):
        errs.append(f"the agent's tool calls: wanted {AGENT_TOOLS} all ok, got {[(c.get('name'), (c.get('response') or {}).get('status')) for c in calls]}")
    elif "hi from adk" not in outputs or not r.get("agent_same_sandbox"):
        errs.append(f"the agent's Execute tool did not run the file its write tool wrote in the same sandbox: {outputs[:300]!r}")
    if r.get("deleted_on_close") is not True:
        errs.append(f"closing the runner did not delete the sandbox (state after close: {r.get('state_after_close')!r})")
    return errs


@check("compat.adk_plugin", "compat", kind="correctness", cost="light")
def adk_plugin(ctx):
    """PlatinumEnvironment commands (exit code, env, a managed process, a 2 s timeout) and file operations, then an ADK
    agent (scripted model) whose PlatinumPlugin tools and EnvironmentToolset share one sandbox; closing the runner
    deletes it."""
    py = adk_python()
    if not os.path.exists(py):
        raise Skip(f"no ADK venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the ADK flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"ADK flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("adk_execute", result.get("execute_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; execute {result['execute_ms']} ms; {len(result.get('agent_calls') or [])} agent tool calls")
