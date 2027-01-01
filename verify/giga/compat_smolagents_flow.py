"""The flow behind compat.smolagents_executor (checks_compat_smolagents.py), run as __main__ by the smolagents venv
with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
"""
from __future__ import annotations

import json
import os
import sys
import time
from typing import Any

sys.path.insert(0, os.environ["GIGA_SDK_PY"])

from smolagents import CodeAgent, Model  # noqa: E402
from smolagents.models import ChatMessage, MessageRole  # noqa: E402
from smolagents.monitoring import AgentLogger, LogLevel  # noqa: E402
from smolagents.utils import AgentError  # noqa: E402
from platinum import NotFoundError, Platinum  # noqa: E402
from platinum.smolagents import PlatinumExecutor  # noqa: E402

STEPS = [
    "import math, platform\nn = math.factorial(10)\nopen('/tmp/giga-smolagents', 'w').write(RUN)\nprint(platform.system(), n)",
    "final_answer(platform.system() + ' ' + str(n))",
]


class Scripted(Model):
    """Writes STEPS' code one step at a time: smolagents' custom-model extension point, no LLM needed."""

    def generate(self, messages: Any, stop_sequences: Any = None, **kwargs: Any) -> ChatMessage:
        step = sum(1 for m in messages if getattr(m, "role", None) == MessageRole.ASSISTANT
                   or (isinstance(m, dict) and m.get("role") == "assistant"))
        code = STEPS[min(step, len(STEPS) - 1)]
        return ChatMessage(role=MessageRole.ASSISTANT, content=f"Thought: step {step}.\n<code>\n{code}\n</code>")


def main() -> dict[str, Any]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    client = Platinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    logger = AgentLogger(level=LogLevel.OFF)
    out: dict[str, Any] = {}
    t0 = time.monotonic()
    ex = PlatinumExecutor(logger=logger, client=client, template=os.environ["GIGA_TEMPLATE"], cpu=cpu,
                          ram_mb=ram_mb, disk_gb=disk_gb, metadata={"giga_run": os.environ["GIGA_RUN"]})
    print("CREATED", ex.sandbox.id, flush=True)
    sid = ex.sandbox.id
    out["start_ms"] = round((time.monotonic() - t0) * 1000)
    try:
        ex.send_variables({"RUN": os.environ["GIGA_RUN"], "x": 20})
        t0 = time.monotonic()
        out["value"] = ex("x * 2").output
        out["step_ms"] = round((time.monotonic() - t0) * 1000)
        try:
            ex("1/0")
            out["error"] = "no error"
        except AgentError as e:
            out["error"] = "ZeroDivisionError" if "ZeroDivisionError" in str(e) else str(e)[:200]
        ex.timeout = 2
        t0 = time.monotonic()
        try:
            ex("import time\ntime.sleep(30)")
            out["timeout"] = {"raised": False}
        except AgentError as e:
            out["timeout"] = {"raised": "maximum execution time" in str(e), "seconds": round(time.monotonic() - t0, 2)}
        ex.timeout = 30
        out["survived"] = ex("x").output
        agent = CodeAgent(tools=[], model=Scripted(), executor=ex, verbosity_level=LogLevel.OFF, max_steps=4)
        with agent:
            out["answer"] = agent.run("What system runs your code, and what is 10 factorial?")
            out["marker"] = ex.sandbox.files.read("/tmp/giga-smolagents").decode()
    finally:
        ex.cleanup()
    try:
        out["state_after_cleanup"] = client.sandboxes.get(sid).get("state")
    except NotFoundError:
        out["state_after_cleanup"] = "not_found"
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(main(), default=str), flush=True)
