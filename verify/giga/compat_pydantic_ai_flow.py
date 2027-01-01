"""The flow behind compat.pydantic_ai_backend (checks_compat_pydantic_ai.py), run as __main__ by the Pydantic AI venv
with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
sys.path.insert(0, os.environ["GIGA_SDK_PY"])

from pydantic_ai import Agent  # noqa: E402
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart, ToolReturnPart  # noqa: E402
from pydantic_ai.models.function import AgentInfo, FunctionModel  # noqa: E402
from pydantic_ai.workspaces import Workspace, WorkspaceTimeoutError  # noqa: E402
from pydantic_ai_harness.file_system import FileSystem  # noqa: E402
from pydantic_ai_harness.shell import Shell  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402
from platinum.pydantic_ai import PlatinumSandbox, PlatinumSandboxBackend  # noqa: E402

AGENT_STEPS = [
    ("create_directory", {"path": "app"}),
    ("write_file", {"path": "app/hi.py", "content": "print('hi from pydantic ai')\n"}),
    ("run_command", {"command": "python3 app/hi.py", "timeout_seconds": 30}),
]


def _scripted(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
    calls = sum(1 for m in messages if isinstance(m, ModelResponse) for p in m.parts if isinstance(p, ToolCallPart))
    if calls < len(AGENT_STEPS):
        name, args = AGENT_STEPS[calls]
        return ModelResponse(parts=[ToolCallPart(tool_name=name, args=args, tool_call_id=f"call_{calls + 1}")])
    return ModelResponse(parts=[TextPart("done")])


async def main() -> dict[str, object]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    client = AsyncPlatinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    backend = PlatinumSandboxBackend(client=client, template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb,
                                     disk_gb=disk_gb, name=f"pydantic-ai-giga-{os.environ['GIGA_RUN'][-6:]}",
                                     env={"GIGA_FLOW": "pydantic-ai"},
                                     create_options={"metadata": {"giga_run": os.environ["GIGA_RUN"]}})
    out: dict[str, object] = {}
    try:
        try:
            out["working_dir"] = await backend.working_dir()  # the first operation creates the sandbox
        finally:
            if backend.ref is not None:
                print("CREATED", backend.ref.id, flush=True)
        t = time.perf_counter()
        r = await backend.run(["sh", "-c", 'echo "hello $GIGA_FLOW $X"; exit 3'], env={"X": "x1"}, timeout=30)
        out["execute_ms"] = round(1000 * (time.perf_counter() - t))
        out["execute"] = {"stdout": r.stdout, "exit_code": r.exit_code}
        r = await backend.run(["sh", "-c", 'echo "managed $X" >&2; exit 4'], env={"X": "x2"})  # no timeout: a managed process
        out["managed"] = {"stderr": r.stderr, "exit_code": r.exit_code}
        t = time.perf_counter()
        try:
            await backend.run(["sh", "-c", "echo early; sleep 10"], timeout=2)
            out["timeout"] = {"raised": False}
        except WorkspaceTimeoutError as e:
            out["timeout"] = {"raised": True, "seconds": round(time.perf_counter() - t, 2), "kept": "early" in e.stdout}
        ws = Workspace(backend)
        await ws.write_bytes("data/a.txt", b"giga-pai\n")
        missing = ""
        try:
            await ws.read_bytes("data/missing.txt")
        except FileNotFoundError:
            missing = "FileNotFoundError"
        out["files"] = {"content": (await ws.read_bytes("data/a.txt")).decode(), "size": (await ws.stat("data/a.txt")).size,
                        "listing": [e.name for e in await ws.list_dir("data")], "missing": missing}
        # An agent whose tools run in the same sandbox: the capability attaches to it by its ref.
        agent = Agent(FunctionModel(_scripted), capabilities=[PlatinumSandbox(client=client), FileSystem(), Shell()])
        result = await agent.run("write and run app/hi.py", workspace=backend.ref)
        out["agent_same_sandbox"] = result.workspace.ref == backend.ref
        out["agent_tool_outputs"] = [str(p.content) for m in result.all_messages() for p in getattr(m, "parts", [])
                                     if isinstance(p, ToolReturnPart)]
    finally:
        await backend.delete_sandbox()
        await client.aclose()
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(asyncio.run(main())), flush=True)
