"""The flow behind browsers.browser_use_adapter (checks_browsers_browser_use.py), run as __main__ by the browser-use
venv with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Two Platinum browsers, each made by platinum.browser_use.PlatinumBrowser and driven by a browser-use 1.0 Agent on a
scripted model (no LLM): the agent's one Python cell opens https://example.com with browser-use's own helpers
(goto_url, wait_for_load, page_info) and delivers the page's title. The first exits with on_exit="delete", the second
with on_exit="pause"; after each exit the flow reads the browser back from the API. The paused one is deleted at the end.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_RUN. Output (stdout): `CREATED <browser id> <sandbox id>` as
soon as a browser exists, then one `RESULT <json>` line. Nothing here prints a CDP URL.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time

# browser-use sends telemetry and checks PyPI by default: neither belongs in an eval run.
os.environ["ANONYMIZED_TELEMETRY"] = "false"
os.environ["BROWSER_USE_NO_UPDATE_CHECK"] = "1"
sys.path.insert(0, os.environ["GIGA_SDK_PY"])

from browser_use import Agent, Browser  # noqa: E402
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart, ToolReturnPart  # noqa: E402
from pydantic_ai.models.function import AgentInfo, FunctionModel  # noqa: E402
from platinum import NotFoundError  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402
from platinum.browser_use import PlatinumBrowser  # noqa: E402

URL = "https://example.com"
CELL = f"goto_url({URL!r})\nwait_for_load()\ninfo = page_info()\nprint('TITLE', info['title'], info['url'])"


def _scripted(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
    """One cell that loads the page, then deliver its title from the REPL."""
    calls = sum(1 for m in messages if isinstance(m, ModelResponse) for p in m.parts if isinstance(p, ToolCallPart))
    if calls == 0:
        return ModelResponse(parts=[ToolCallPart(tool_name="python", args={"code": CELL}, tool_call_id="call_1")])
    return ModelResponse(parts=[ToolCallPart(tool_name="finish_from_repl", args={"expression": "info['title']", "success": True},
                                             tool_call_id="call_2")])


async def _one(client: AsyncPlatinum, on_exit: str, workspace: str) -> dict[str, object]:
    out: dict[str, object] = {"on_exit": on_exit}
    pb = PlatinumBrowser(client=client, name=f"giga-bu-{on_exit}-{os.environ['GIGA_RUN'][-6:]}", on_exit=on_exit,
                         ttl_seconds=900)
    t = time.perf_counter()
    async with pb as browser:
        out["create_ms"] = round(1000 * (time.perf_counter() - t))
        out["cdp_ready_ms"] = round(1000 * (pb.cdp_ready_s or 0))  # part of create_ms: the URL answering
        print("CREATED", pb.id, pb.info.get("sandbox_id") or "-", flush=True)
        out["browser_id"] = pb.id
        out["is_browser_use_browser"] = type(browser) is Browser and browser.kind == "cdp"
        out["cdp_access"] = pb.info.get("cdp_access")
        agent = Agent("Open https://example.com and give its title.", llm=FunctionModel(_scripted), browser=browser,
                      judge=False, workspace=workspace)
        t = time.perf_counter()
        result = await agent.run(max_steps=4, timeout=240)
        out["agent_ms"] = round(1000 * (time.perf_counter() - t))
        out["title"] = result.final_result()
        out["errors"] = [e for e in result.errors() if e][:3]
        out["cell_output"] = next((str(p.content)[:300] for m in getattr(result, "messages", []) or []
                                   for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart) and p.tool_name == "python"), None)
    try:
        after = await client.browsers.get(str(pb.id))
        out["status_after_exit"] = after.get("status")
    except NotFoundError:
        out["status_after_exit"] = "not_found"
    return out


async def main() -> dict[str, object]:
    client = AsyncPlatinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    runs: list[dict[str, object]] = []
    try:
        with tempfile.TemporaryDirectory(prefix="giga-bu-") as ws:
            for on_exit in ("delete", "pause"):
                runs.append(await _one(client, on_exit, os.path.join(ws, on_exit)))
    finally:
        # the paused browser is the flow's to delete; the check deletes whatever is left after a crash
        for r in runs:
            if r.get("on_exit") == "pause" and r.get("browser_id"):
                try:
                    await client.browsers.delete(str(r["browser_id"]))
                    after = await client.browsers.get(str(r["browser_id"]))
                    r["status_after_cleanup"] = after.get("status")
                except NotFoundError:
                    r["status_after_cleanup"] = "not_found"
        await client.aclose()
    return {"runs": runs}


if __name__ == "__main__":
    print("RESULT", json.dumps(asyncio.run(main())), flush=True)
