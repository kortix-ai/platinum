"""sandbox.computer: one POST to /computer/* per call, the body exactly the action."""
import asyncio
import base64
import json

import httpx
import pytest

from platinum import ConflictError, Platinum, Sandbox
from platinum.aio import AsyncPlatinum, AsyncSandbox

PNG = base64.b64encode(b"\x89PNG").decode()


def _handler(seen, status=200, body=None):
    def h(req: httpx.Request) -> httpx.Response:
        payload = json.loads(req.content or b"{}")
        seen.append((req.method, req.url.path, payload))
        return httpx.Response(status, json=body if body is not None else {
            "action": payload.get("action", "screenshot"), "cursor": {"x": 1, "y": 2},
            "display": {"width": 1280, "height": 800},
            "screenshot": {"type": "image/png", "data": PNG, "bytes": 4}, "duration_ms": 5})
    return h


def test_action_passes_tool_input_through():
    seen = []
    sbx = Sandbox(Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))), "sbx_1")
    tool_input = {"action": "left_click", "coordinate": [10, 20], "text": "shift"}
    r = sbx.computer.action(tool_input)
    assert seen == [("POST", "/v1/sandboxes/sbx_1/computer/action", tool_input)]
    assert r["screenshot"]["data"] == PNG


def test_helpers_build_the_matching_actions():
    seen = []
    sbx = Sandbox(Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))), "sbx_1")
    sbx.computer.click(1, 2, button="right")
    sbx.computer.click(1, 2, double=True)
    sbx.computer.type("hi", screenshot=False)
    sbx.computer.key("ctrl+l")
    sbx.computer.scroll("down", 5, at=(3, 4))
    sbx.computer.drag((0, 0), (9, 9))
    assert sbx.computer.cursor_position() == {"x": 1, "y": 2}
    assert sbx.computer.screenshot_png() == b"\x89PNG"
    assert [b for _, _, b in seen] == [
        {"action": "right_click", "coordinate": [1, 2]},
        {"action": "double_click", "coordinate": [1, 2]},
        {"action": "type", "text": "hi", "screenshot": False},
        {"action": "key", "text": "ctrl+l"},
        {"action": "scroll", "scroll_direction": "down", "scroll_amount": 5, "coordinate": [3, 4]},
        {"action": "left_click_drag", "start_coordinate": [0, 0], "coordinate": [9, 9]},
        {"action": "cursor_position"},
        {},
    ]
    assert seen[-1][1] == "/v1/sandboxes/sbx_1/computer/screenshot"


def test_no_desktop_raises_conflict():
    seen = []
    body = {"error": "this sandbox has no desktop to drive", "code": "desktop_unavailable"}
    sbx = Sandbox(Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen, 409, body))), "sbx_1")
    with pytest.raises(ConflictError) as e:
        sbx.computer.screenshot()
    assert e.value.code == "desktop_unavailable"


def test_async_twin():
    async def go():
        seen = []
        async with AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(_handler(seen))) as dn:
            sbx = AsyncSandbox(dn, "sbx_1")
            await sbx.computer.key("Return", screenshot=False)
            assert await sbx.computer.screenshot_png() == b"\x89PNG"
        assert seen[0] == ("POST", "/v1/sandboxes/sbx_1/computer/action", {"action": "key", "text": "Return", "screenshot": False})
    asyncio.run(go())
