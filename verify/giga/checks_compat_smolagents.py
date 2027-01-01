"""The smolagents executor (packages/sdk-py/platinum/smolagents.py), driven the way a user drives it: PlatinumExecutor
(state kept between steps, an error and a 2 s timeout reported to the model, state surviving the timeout), then a
CodeAgent (scripted model) passed executor=PlatinumExecutor(...) whose code runs in the sandbox and ends with
final_answer; cleanup deletes the sandbox.

The SDK lives outside the repo in its own venv, apart from /opt/giga-sdk/py (its dependencies differ from the
Daytona and E2B SDKs'). Every package is pinned with a hash, so nothing resolves at install time:
    python3 -m venv /opt/giga-sdk/smolagents
    /opt/giga-sdk/smolagents/bin/pip install --require-hashes -r verify/giga/requirements-smolagents.txt
(regenerate: printf "smolagents==<v>\nhttpx>=0.25\n" | uv pip compile - --python-version 3.12 --python-platform
x86_64-manylinux_2_28 --generate-hashes --no-header -o requirements-smolagents.txt). GIGA_SMOLAGENTS_PY overrides
the interpreter. The flow (compat_smolagents_flow.py) runs under it with THIS checkout's packages/sdk-py first on
sys.path, so it tests the executor in this tree, not a released one. A missing venv Skips.
"""
from __future__ import annotations

import json
import os
import subprocess

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_PY = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-py"))
FLOW = os.path.join(HERE, "compat_smolagents_flow.py")


def smolagents_python() -> str:
    return os.environ.get("GIGA_SMOLAGENTS_PY", "/opt/giga-sdk/smolagents/bin/python")


def parse_flow(stdout: str) -> tuple[list[str], dict | None]:
    """(sandbox ids the flow created, its RESULT object or None)."""
    created, result = [], None
    for line in stdout.splitlines():
        if line.startswith("CREATED "):
            created.append(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    return created, result


def flow_errors(r: dict, run_id: str) -> list[str]:
    """What the flow observed that a correct executor would not."""
    errs = []
    if r.get("value") != "40":
        errs.append(f"a step's value: wanted '40' from a variable sent before, got {r.get('value')!r}")
    if r.get("error") != "ZeroDivisionError":
        errs.append(f"an exception in the code: wanted an AgentError naming ZeroDivisionError, got {r.get('error')!r}")
    to = r.get("timeout") or {}
    if not to.get("raised") or not 1.5 <= float(to.get("seconds") or 0) < 15:
        errs.append(f"a 2 s timeout on `time.sleep(30)`: wanted an AgentError after about 2 s, got {to}")
    if r.get("survived") != "20":
        errs.append(f"state after the timeout: wanted x == 20, got {r.get('survived')!r}")
    if r.get("answer") != "Linux 3628800" or r.get("marker") != run_id:
        errs.append(f"the CodeAgent's code did not run in the sandbox: answer {r.get('answer')!r}, marker {r.get('marker')!r}")
    if r.get("state_after_cleanup") not in ("not_found", "deleted"):
        errs.append(f"cleanup did not delete the sandbox (state {r.get('state_after_cleanup')!r})")
    return errs


@check("compat.smolagents_executor", "compat", kind="correctness", cost="light")
def smolagents_executor(ctx):
    """PlatinumExecutor keeps state between steps, reports an error and a 2 s timeout to the model, and a CodeAgent
    (scripted model) with executor=PlatinumExecutor(...) runs its code in the sandbox to a final answer."""
    py = smolagents_python()
    if not os.path.exists(py):
        raise Skip(f"no smolagents venv at {py} (see this module's docstring)")
    ctx.reserve(1)
    env = {**os.environ, "GIGA_SDK_PY": SDK_PY, "GIGA_API": ctx.t.api, "GIGA_KEY": ctx.t.key,
           "GIGA_TEMPLATE": ctx.t.template, "GIGA_SHAPE": json.dumps(list(ctx.t.shape)), "GIGA_RUN": ctx.run_id}
    try:
        p = subprocess.run([py, "-I", FLOW], env=env, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired as e:
        created, _ = parse_flow(e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or ""))
        for sid in created:
            ctx.adopt(sid)
        raise Fail("the smolagents flow ran past 600 s")
    created, result = parse_flow(p.stdout)
    for sid in created:
        ctx.adopt(sid)  # giga deletes whatever the flow did not
    if p.returncode != 0 or result is None:
        tail = (p.stderr or p.stdout).strip().splitlines()[-3:]
        raise Fail(f"smolagents flow exit {p.returncode}: {' | '.join(tail)[:400]}")
    ctx.time("smolagents_step", result.get("step_ms", 0))
    errs = flow_errors(result, ctx.run_id)
    if errs:
        raise Fail("; ".join(errs))
    ctx.note(f"{len(created)} sandbox; start {result['start_ms']} ms; step {result['step_ms']} ms; answer {result['answer']!r}")
