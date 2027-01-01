"""The flow behind compat.inspect_ai_sandbox (checks_compat_inspect_ai.py), run as __main__ by the Inspect AI venv
with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
from typing import Any

sys.path.insert(0, os.environ["GIGA_SDK_PY"])
# The provider reads its key and API from the environment, as `inspect eval --sandbox platinum` does.
os.environ["PT_TOKEN"] = os.environ["GIGA_KEY"]
os.environ["PT_API_URL"] = os.environ["GIGA_API"]

from inspect_ai import Task, eval  # noqa: E402
from inspect_ai.dataset import Sample  # noqa: E402
from inspect_ai.model import ModelOutput, get_model  # noqa: E402
from inspect_ai.scorer import includes  # noqa: E402
from inspect_ai.solver import Generate, Solver, TaskState, generate, solver, use_tools  # noqa: E402
from inspect_ai.tool import bash  # noqa: E402
from inspect_ai.util import SandboxTimeoutError, sandbox  # noqa: E402
from platinum import NotFoundError, Platinum  # noqa: E402
from platinum.inspect_ai import PlatinumSandboxEnvironment, PlatinumSandboxEnvironmentConfig  # noqa: E402

PROBE: dict[str, Any] = {}


@solver
def probe() -> Solver:
    """Drives the sample's sandbox through the provider before the agent runs."""

    async def solve(state: TaskState, generate: Generate) -> TaskState:
        env = sandbox().as_type(PlatinumSandboxEnvironment)
        PROBE["id"] = env.sandbox.id
        print("CREATED", env.sandbox.id, flush=True)
        t0 = time.monotonic()
        r = await env.exec(["sh", "-c", 'cat; echo "$GIGA_FLOW"; exit 3'], input="from stdin\n",
                           env={"GIGA_FLOW": "inspect"}, timeout=30)
        PROBE["exec_ms"] = round((time.monotonic() - t0) * 1000)
        PROBE["exec"] = {"stdout": r.stdout, "returncode": r.returncode}
        r = await env.exec(["sh", "-c", "echo managed >&2; exit 4"], timeout=120)  # past one exec request
        PROBE["managed"] = {"stderr": r.stderr, "returncode": r.returncode}
        t0 = time.monotonic()
        try:
            await env.exec(["sh", "-c", "echo early; sleep 10"], timeout=2)
            PROBE["timeout"] = {"raised": False}
        except SandboxTimeoutError as e:
            PROBE["timeout"] = {"raised": True, "reason": e.reason, "kept": e.truncated_output == "early\n",
                                "seconds": round(time.monotonic() - t0, 2)}
        # exec_remote goes through Inspect's tools server, which a call starts in the background and
        # which has to outlive that call (Platinum stops a call's process group when it returns).
        r = await sandbox().exec_remote(["sh", "-c", "echo remote; echo err >&2; exit 5"], stream=False)
        PROBE["exec_remote"] = {"stdout": r.stdout, "returncode": r.returncode}
        await env.write_file("data/blob.bin", b"\xc3\x28giga")
        PROBE["binary_round_trip"] = await env.read_file("data/blob.bin", text=False) == b"\xc3\x28giga"
        try:
            await env.read_file("missing.txt")
            PROBE["missing"] = "no error"
        except FileNotFoundError:
            PROBE["missing"] = "FileNotFoundError"
        return state

    return solve


def main() -> dict[str, Any]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    config = PlatinumSandboxEnvironmentConfig(template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb,
                                              disk_gb=disk_gb, metadata={"giga_run": os.environ["GIGA_RUN"]})
    model = get_model("mockllm/model", custom_outputs=[
        ModelOutput.for_tool_call("mockllm/model", "bash", {"command": "cat note.txt; uname -s"}),
        ModelOutput.from_content("mockllm/model", "giga-inspect"),
    ])
    task = Task(
        dataset=[Sample(input="Read note.txt", target="giga-inspect", files={"note.txt": "giga-inspect\n"})],
        solver=[probe(), use_tools(bash(timeout=120)), generate()],
        scorer=includes(),
        sandbox=("platinum", config),
    )
    with tempfile.TemporaryDirectory() as logs:  # the log's samples are read from it, so read them in here
        log = eval(task, model=model, log_dir=logs, display="none")[0]
        out: dict[str, Any] = {"status": log.status, "error": str(log.error)[:300] if log.error else None, **PROBE}
        if log.samples:
            sample = log.samples[0]
            out["score"] = sample.scores["includes"].value if sample.scores else None
            out["tool_outputs"] = [m.text for m in sample.messages if m.role == "tool"]
    if PROBE.get("id"):
        client = Platinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
        try:
            state = client.sandboxes.get(PROBE["id"]).get("state")
        except NotFoundError:
            state = "not_found"
        out["state_after_eval"] = state
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(main()), flush=True)
