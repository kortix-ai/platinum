"""The flow behind browsers.browser_use_adapter (checks_browsers_browser_use.py), run as __main__ by the browser-use
venv with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Four Platinum browsers, each made by platinum.browser_use.PlatinumBrowser and driven by a browser-use 1.0 Agent on a
scripted model (no LLM) whose one Python cell opens https://example.com with browser-use's own helpers (goto_url,
wait_for_load, page_info, js, cdp):

- "delete" and "pause": the cell delivers the page's title; one exits with on_exit="delete", the other with
  on_exit="pause". After each exit the flow reads the browser back from the API. The paused one is deleted at the end.
- "profile-save" and "profile-load": both start from a saved profile the flow creates, so the adapter makes them
  restricted (its default with a profile_id). Each cell calls cdp("Network.getAllCookies"), which a restricted browser
  must refuse. The first sets a cookie with document.cookie and exits with save_profile=True; the second, from the same
  profile, must read that cookie back. The profile is deleted at the end.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_RUN. Output (stdout): `PROFILE <profile id>` and
`CREATED <browser id> <sandbox id>` as soon as each exists, then one `RESULT <json>` line. Nothing here prints a CDP URL.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time
from typing import Any, Callable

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
COOKIE = "giga_bu"


def profile_cell(set_value: str | None) -> str:
    """Open the page, set the cookie when asked, try to export the cookie jar, and leave `out` for the delivery. What
    the export raised is recorded as it is: the check decides whether it is the restricted filter's refusal."""
    set_cookie = f"document.cookie = '{COOKIE}={set_value}; max-age=86400; path=/; secure; samesite=lax'"
    return "\n".join([
        "import json",
        f"goto_url({URL!r})",
        "wait_for_load()",
        *([f"js({set_cookie!r})"] if set_value else []),
        "try:",
        "    jar = cdp('Network.getAllCookies')",
        "    all_cookies = f\"answered {len(jar.get('cookies', []))} cookies\" if 'cookies' in jar else 'answered ' + str(jar)[:80]",
        "except Exception as e:",
        "    all_cookies = 'raised ' + type(e).__name__ + ': ' + str(e)[:300]",
        "out = {'title': page_info()['title'], 'all_cookies': all_cookies, 'cookie': js('document.cookie') or ''}",
        "print('OUT', json.dumps(out))",
    ])


def scripted(cell: str, deliver: str) -> Callable[[list[ModelMessage], AgentInfo], ModelResponse]:
    """One cell, then deliver `deliver` (a REPL expression) with finish_from_repl."""
    def model(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        calls = sum(1 for m in messages if isinstance(m, ModelResponse) for p in m.parts if isinstance(p, ToolCallPart))
        if calls == 0:
            return ModelResponse(parts=[ToolCallPart(tool_name="python", args={"code": cell}, tool_call_id="call_1")])
        return ModelResponse(parts=[ToolCallPart(tool_name="finish_from_repl", args={"expression": deliver, "success": True},
                                                 tool_call_id="call_2")])
    return model


async def _one(client: AsyncPlatinum, kind: str, workspace: str, cell: str, deliver: str, **options: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"kind": kind, "on_exit": options.get("on_exit", "delete")}
    pb = PlatinumBrowser(client=client, name=f"giga-bu-{kind}-{os.environ['GIGA_RUN'][-6:]}", ttl_seconds=900, **options)
    t = time.perf_counter()
    async with pb as browser:
        out["create_ms"] = round(1000 * (time.perf_counter() - t))
        out["cdp_ready_ms"] = round(1000 * (pb.cdp_ready_s or 0))  # part of create_ms: the URL answering
        print("CREATED", pb.id, pb.info.get("sandbox_id") or "-", flush=True)
        out["browser_id"] = pb.id
        out["is_browser_use_browser"] = type(browser) is Browser and browser.kind == "cdp"
        out["cdp_access"] = pb.info.get("cdp_access")  # what the API made, from the create's answer
        out["max_duration_minutes"] = pb.info.get("max_duration_minutes")
        agent = Agent("Open https://example.com and give its title.", llm=FunctionModel(scripted(cell, deliver)),
                      browser=browser, judge=False, workspace=workspace)
        t = time.perf_counter()
        result = await agent.run(max_steps=4, timeout=240)
        out["agent_ms"] = round(1000 * (time.perf_counter() - t))
        out["delivered"] = result.final_result()
        out["errors"] = [e for e in result.errors() if e][:3]
        out["cell_output"] = next((str(p.content)[:300] for m in getattr(result, "messages", []) or []
                                   for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart) and p.tool_name == "python"), None)
    if deliver == "info['title']":
        out["title"] = out["delivered"]
    else:
        try:
            got = json.loads(out["delivered"] or "")
        except (TypeError, ValueError):
            got = {}
        out["title"], out["all_cookies"], out["cookie"] = got.get("title"), got.get("all_cookies"), got.get("cookie")
    try:
        after = await client.browsers.get(str(pb.id))
        out["status_after_exit"] = after.get("status")
    except NotFoundError:
        out["status_after_exit"] = "not_found"
    return out


async def main() -> dict[str, Any]:
    client = AsyncPlatinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    runs: list[dict[str, Any]] = []
    profile: dict[str, Any] = {}
    value = f"v{os.environ['GIGA_RUN'][-6:]}"
    try:
        with tempfile.TemporaryDirectory(prefix="giga-bu-") as ws:
            for on_exit in ("delete", "pause"):
                runs.append(await _one(client, on_exit, os.path.join(ws, on_exit), CELL, "info['title']", on_exit=on_exit))
            made = await client.browsers.profiles.create(f"giga-bu-{os.environ['GIGA_RUN'][-6:]}")
            profile["id"] = str(made["id"])
            print("PROFILE", profile["id"], flush=True)
            runs.append(await _one(client, "profile-save", os.path.join(ws, "save"), profile_cell(value), "json.dumps(out)",
                                   profile_id=profile["id"], save_profile=True))
            saved = await client.browsers.profiles.get(profile["id"])
            profile["cookie_count_after_save"] = saved.get("cookie_count")
            profile["saved"] = bool(saved.get("saved_at"))
            runs.append(await _one(client, "profile-load", os.path.join(ws, "load"), profile_cell(None), "json.dumps(out)",
                                   profile_id=profile["id"]))
            profile["cookie_read_back"] = f"{COOKIE}={value}" in str(runs[-1].get("cookie") or "")
    finally:
        # the paused browser and the profile are the flow's to delete; the check deletes whatever is left after a crash
        for r in runs:
            if r.get("on_exit") == "pause" and r.get("browser_id"):
                try:
                    await client.browsers.delete(str(r["browser_id"]))
                    after = await client.browsers.get(str(r["browser_id"]))
                    r["status_after_cleanup"] = after.get("status")
                except NotFoundError:
                    r["status_after_cleanup"] = "not_found"
        if profile.get("id"):
            try:
                await client.browsers.profiles.delete(profile["id"])
                profile["deleted"] = True
            except NotFoundError:
                profile["deleted"] = True
        await client.aclose()
    return {"runs": runs, "profile": profile}


if __name__ == "__main__":
    print("RESULT", json.dumps(asyncio.run(main())), flush=True)
