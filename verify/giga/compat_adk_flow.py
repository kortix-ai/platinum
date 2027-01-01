"""The flow behind compat.adk_plugin (checks_compat_adk.py), run as __main__ by the ADK venv with this checkout's
packages/sdk-py first on sys.path. It imports nothing from giga.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import sys
import time
from typing import Any, AsyncGenerator

sys.path.insert(0, os.environ["GIGA_SDK_PY"])
logging.disable(logging.WARNING)  # ADK logs a warning per scripted model turn (no token usage)

from google.adk.agents import Agent  # noqa: E402
from google.adk.apps import App  # noqa: E402
from google.adk.models.base_llm import BaseLlm  # noqa: E402
from google.adk.models.llm_request import LlmRequest  # noqa: E402
from google.adk.models.llm_response import LlmResponse  # noqa: E402
from google.adk.runners import InMemoryRunner  # noqa: E402
from google.adk.tools.environment import EnvironmentToolset  # noqa: E402
from google.genai import types  # noqa: E402
from platinum import NotFoundError  # noqa: E402
from platinum.adk import PlatinumEnvironment, PlatinumPlugin  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402

AGENT_STEPS = [
    ("write_file_to_platinum", {"file_path": "app/hi.py", "content": "print('hi from adk')\n"}),
    ("execute_code_in_platinum", {"code": "import os\nprint(sorted(os.listdir('app')))", "timeout": 30}),
    ("Execute", {"command": "python3 app/hi.py"}),
    ("list_files_in_platinum", {"path": "app"}),
]


class ScriptedModel(BaseLlm):
    """Calls AGENT_STEPS' tools one by one, then answers: ADK's custom-model extension point, no LLM needed."""

    async def generate_content_async(self, llm_request: LlmRequest, stream: bool = False) -> AsyncGenerator[LlmResponse, None]:
        answered = sum(1 for c in llm_request.contents for p in (c.parts or []) if p.function_response)
        if answered < len(AGENT_STEPS):
            name, args = AGENT_STEPS[answered]
            part = types.Part(function_call=types.FunctionCall(name=name, args=args, id=f"call_{answered + 1}"))
        else:
            part = types.Part(text="done")
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


async def main() -> dict[str, Any]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    client = AsyncPlatinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    env = PlatinumEnvironment(client=client, template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb,
                              disk_gb=disk_gb, name=f"adk-giga-{os.environ['GIGA_RUN'][-6:]}",
                              env={"GIGA_FLOW": "adk"}, create_options={"metadata": {"giga_run": os.environ["GIGA_RUN"]}})
    out: dict[str, Any] = {}
    sid = None
    try:
        try:
            await env.initialize()
        finally:
            sid = env.sandbox_id
            if sid is not None:
                print("CREATED", sid, flush=True)
        t = time.perf_counter()
        r = await env.execute('echo "hello $GIGA_FLOW $(pwd)"; exit 3', timeout=30)
        out["execute_ms"] = round(1000 * (time.perf_counter() - t))
        out["execute"] = {"stdout": r.stdout, "exit_code": r.exit_code}
        r = await env.execute("echo managed >&2; exit 4")  # no timeout: a managed process
        out["managed"] = {"stderr": r.stderr, "exit_code": r.exit_code}
        t = time.perf_counter()
        r = await env.execute("echo early; sleep 10", timeout=2)
        out["timeout"] = {"timed_out": r.timed_out, "exit_code": r.exit_code, "kept": r.stdout == "early\n",
                          "seconds": round(time.perf_counter() - t, 2)}
        await env.write_file("data/a.txt", "giga-adk\n")
        missing = ""
        try:
            await env.read_file("data/missing.txt")
        except FileNotFoundError:
            missing = "FileNotFoundError"
        out["files"] = {"content": (await env.read_file("data/a.txt")).decode(),
                        "listing": [e["name"] for e in await env.list_dir("data")], "missing": missing}
        # An agent whose plugin tools and ADK EnvironmentToolset share the sandbox; the App owns the plugin.
        plugin = PlatinumPlugin(environment=env)
        agent = Agent(name="giga_agent", model=ScriptedModel(model="giga-scripted"), instruction="Use the sandbox.",
                      tools=[*plugin.get_tools(), EnvironmentToolset(environment=env)])
        runner = InMemoryRunner(app=App(name="giga_adk", root_agent=agent, plugins=[plugin]))
        try:
            session = await runner.session_service.create_session(app_name="giga_adk", user_id="giga")
            calls = []
            message = types.Content(role="user", parts=[types.Part(text="write and run app/hi.py")])
            async for event in runner.run_async(user_id="giga", session_id=session.id, new_message=message):
                calls += [{"name": f.name, "response": f.response} for f in event.get_function_responses()]
            out["agent_calls"] = calls
            out["agent_same_sandbox"] = plugin.sandbox_id == sid
        finally:
            await runner.close()
        try:
            state = (await client.sandboxes.get(sid or "")).get("state")
        except NotFoundError:
            state = "not_found"
        out["state_after_close"] = state
        out["deleted_on_close"] = state in ("not_found", "deleted")
    finally:
        if sid is not None and not out.get("deleted_on_close"):
            try:
                await client.sandboxes.delete(sid)
            except NotFoundError:
                pass
        await client.aclose()
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(asyncio.run(main()), default=str), flush=True)
