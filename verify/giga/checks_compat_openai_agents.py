"""The OpenAI Agents SDK sandbox provider (packages/sdk-py/platinum/openai_agents.py), driven the way a user
drives it: a SandboxAgent session's exec, timeout, files, persist_workspace and hydrate_workspace on the target.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its pydantic pin differs from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/oai
    /opt/giga-sdk/oai/bin/pip install --require-hashes -r verify/giga/requirements-openai-agents.txt
(regenerate: printf "openai-agents==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12 --python-platform
x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-openai-agents.txt). GIGA_OAI_PY overrides
the interpreter. The flow (compat_openai_agents_flow.py) runs under it with THIS checkout's packages/sdk-py
first on sys.path, so it tests the provider in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_openai_agents_flow.py")


def oai_python() -> str:
    return os.environ.get("GIGA_OAI_PY", "/opt/giga-sdk/oai/bin/python")


def parse_flow(stdout: str) -> tuple[list[str], dict | None]:
    """(sandbox ids the flow created, its RESULT object or None)."""
    created, result = [], None
    for line in stdout.splitlines():
        if line.startswith("CREATED "):
            created.append(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    return created, result


def _unbanner(r: dict, text: object) -> object:
    """Drop the login profile's output (recorded by the flow as login_banner) from the front of a command's stdout."""
    b = r.get("login_banner") or ""
    return text[len(b):] if b and isinstance(text, str) and text.startswith(b) else text


def flow_errors(r: dict) -> list[str]:
    """What the flow observed that a correct provider would not."""
    r = dict(r)
    if isinstance(r.get("exec"), dict):
        r["exec"] = {**r["exec"], "stdout": _unbanner(r, r["exec"].get("stdout"))}
    r["hydrated"] = _unbanner(r, r.get("hydrated"))
    errs = []
    if r.get("exec") != {"stdout": "from-options\n/workspace\n", "exit_code": 3}:
        errs.append(f"exec: wanted the options env, cwd /workspace and exit 3, got {r.get('exec')}")
    if r.get("timeout") != "ExecTimeoutError" or not 0.5 <= float(r.get("timeout_s", 0)) < 5:
        errs.append(f"a 1 s timeout on `sleep 5`: wanted ExecTimeoutError within 5 s, got {r.get('timeout')} after {r.get('timeout_s')} s")
    if r.get("read") != "giga-oai\n":
        errs.append(f"write then read: got {r.get('read')!r}")
    if not r.get("archive_bytes"):
        errs.append("persist_workspace returned an empty archive")
    if r.get("hydrated") != "giga-oai\n":
        errs.append(f"hydrate_workspace into a new sandbox: notes/giga.txt reads {r.get('hydrated')!r}")
    return errs


@check("compat.openai_agents_provider", "compat", kind="correctness", cost="light")
def openai_agents_provider(ctx):
    """A SandboxAgent session on the target: exec in /workspace with the options env, a 1 s timeout, write/read,
    persist_workspace, then hydrate_workspace into a second sandbox."""
    py = oai_python()
    if not os.path.exists(py):
        raise Skip(f"no OpenAI Agents SDK venv at {py} (see this module's docstring)")
    ctx.reserve(2)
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
    ctx.time("openai_agents_exec", result.get("exec_ms", 0))
    errs = flow_errors(result)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandboxes; exec {result['exec_ms']} ms; archive {result['archive_bytes']} B")
