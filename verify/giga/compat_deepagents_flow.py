"""The flow behind compat.deepagents_backend (checks_compat_deepagents.py), run as __main__ by the Deep Agents venv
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

from deepagents import create_deep_agent  # noqa: E402
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel  # noqa: E402
from langchain_core.messages import AIMessage, ToolMessage  # noqa: E402
from platinum import Platinum  # noqa: E402
from platinum.deepagents import PlatinumSandbox  # noqa: E402


class _Scripted(GenericFakeChatModel):
    def bind_tools(self, tools: Any, **kwargs: Any) -> Any:  # the fake model ignores the tool schema
        return self


def _call(n: int, name: str, args: dict[str, Any]) -> AIMessage:
    return AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"call_{n}", "type": "tool_call"}])


def main() -> dict[str, object]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    client = Platinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    backend = PlatinumSandbox.create(client=client, template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb,
                                     disk_gb=disk_gb, name=f"giga-da-{os.environ['GIGA_RUN'][-6:]}",
                                     metadata={"giga_run": os.environ["GIGA_RUN"]})
    print("CREATED", backend.id, flush=True)
    out: dict[str, object] = {}
    try:
        t = time.perf_counter()
        r = backend.execute("echo hello; exit 3", timeout=30)
        out["execute_ms"] = round(1000 * (time.perf_counter() - t))
        out["execute"] = {"output": r.output, "exit_code": r.exit_code}
        t = time.perf_counter()
        r = backend.execute("echo early; sleep 10", timeout=2)
        out["timeout"] = {"exit_code": r.exit_code, "seconds": round(time.perf_counter() - t, 2), "kept": "early" in r.output}
        up = backend.upload_files([("/workspace/data/a.txt", b"giga-da\n")])
        down = backend.download_files(["/workspace/data/a.txt", "/workspace/data/missing.txt"])
        out["files"] = {"upload_error": up[0].error, "content": (down[0].content or b"").decode(), "missing": down[1].error}
        model = _Scripted(messages=iter([
            _call(1, "write_file", {"file_path": "/workspace/app/hi.py", "content": "print('hi from deep agents')\n"}),
            _call(2, "execute", {"command": "python3 /workspace/app/hi.py"}),
            AIMessage(content="done"),
        ]))
        agent = create_deep_agent(model=model, backend=backend)
        result = agent.invoke({"messages": [{"role": "user", "content": "write and run hi.py"}]})
        tools = [str(m.content) for m in result["messages"] if isinstance(m, ToolMessage)]
        out["agent_tool_outputs"] = tools
    finally:
        backend.delete_sandbox()
        client.close()
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(main()), flush=True)
