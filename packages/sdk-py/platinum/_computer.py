"""Computer use: drive a desktop sandbox (template ``pt-desktop``) by screenshot,
mouse and keyboard — ``sandbox.computer``.

    sbx = pt.sandboxes.create(template="pt-desktop")
    shot = sbx.computer.screenshot()            # {"screenshot": {"data": <PNG base64>}, ...}
    sbx.computer.click(640, 400)
    sbx.computer.type("hello")
    sbx.computer.key("Return")

``action()`` takes a computer-use model's tool input as it is
(``{"action": "left_click", "coordinate": [x, y]}``, ``{"action": "key", "text": "ctrl+l"}``)
and returns the cursor and, for every action but ``cursor_position``, a screenshot
taken after it, so an agent loop passes the tool call through unchanged.
"""
from __future__ import annotations

import base64
from typing import TYPE_CHECKING, Any, Dict, List, Literal, Optional, Tuple

if TYPE_CHECKING:  # pragma: no cover
    from . import Sandbox
    from .aio import AsyncSandbox

ComputerActionName = Literal[
    "screenshot", "cursor_position", "mouse_move",
    "left_click", "right_click", "middle_click", "double_click", "triple_click",
    "left_click_drag", "left_mouse_down", "left_mouse_up",
    "scroll", "key", "hold_key", "type", "wait",
]

# The server bounds every action well inside a minute (a 4000-character type, or
# a 30 s wait and its screenshot, are the longest).
_ACTION_TIMEOUT_S = 120.0
_SCREENSHOT_TIMEOUT_S = 60.0


def _path(sandbox_id: str, verb: str) -> str:
    from . import _resource_id_segment  # late: platinum/__init__ imports this module
    return f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}/computer/{verb}"


def _drop_none(d: Dict[str, Any]) -> Dict[str, Any]:
    return {k: v for k, v in d.items() if v is not None}


def _click_action(button: str, double: bool) -> str:
    if double:
        return "double_click"
    return {"left": "left_click", "right": "right_click", "middle": "middle_click"}[button]


def png_bytes(result: Dict[str, Any]) -> bytes:
    """The PNG of a result that carries a screenshot."""
    return base64.b64decode(result["screenshot"]["data"])


class SandboxComputer:
    """``sandbox.computer`` (sync)."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def action(self, input: Optional[Dict[str, Any]] = None, **fields: Any) -> Dict[str, Any]:
        """Run one action: ``action({"action": "left_click", "coordinate": [10, 20]})``
        or ``action(action="key", text="ctrl+l")``. Raises 409 ``desktop_unavailable``
        when the sandbox has no desktop. ``screenshot_error`` in the answer means the action
        was done and only its screenshot failed: call ``screenshot()``, do not repeat the action."""
        body = _drop_none({**(input or {}), **fields})
        return self._c.request("POST", _path(self._id, "action"), json=body, timeout=_ACTION_TIMEOUT_S)

    def screenshot(self) -> Dict[str, Any]:
        """A screenshot of the whole screen: ``{"screenshot": {"type", "data", "bytes"}, "display", "cursor", ...}``."""
        return self._c.request("POST", _path(self._id, "screenshot"), json={}, timeout=_SCREENSHOT_TIMEOUT_S)

    def screenshot_png(self) -> bytes:
        return png_bytes(self.screenshot())

    def click(self, x: int, y: int, button: str = "left", double: bool = False,
              modifiers: Optional[str] = None, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return self.action(action=_click_action(button, double), coordinate=[x, y], text=modifiers, screenshot=screenshot)

    def move_mouse(self, x: int, y: int, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return self.action(action="mouse_move", coordinate=[x, y], screenshot=screenshot)

    def drag(self, start: Tuple[int, int], end: Tuple[int, int], screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return self.action(action="left_click_drag", start_coordinate=list(start), coordinate=list(end), screenshot=screenshot)

    def scroll(self, direction: str, amount: int = 3, at: Optional[Tuple[int, int]] = None,
               screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return self.action(action="scroll", scroll_direction=direction, scroll_amount=amount,
                           coordinate=list(at) if at else None, screenshot=screenshot)

    def type(self, text: str, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        """Type text as keystrokes (at most 4000 characters a call)."""
        return self.action(action="type", text=text, screenshot=screenshot)

    def key(self, keys: str, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        """Press keys: ``"Return"``, ``"ctrl+l"``, ``"ctrl+a Delete"``."""
        return self.action(action="key", text=keys, screenshot=screenshot)

    def cursor_position(self) -> Dict[str, int]:
        return self.action(action="cursor_position")["cursor"]


class AsyncSandboxComputer:
    """``sandbox.computer`` (async twin of :class:`SandboxComputer`)."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def action(self, input: Optional[Dict[str, Any]] = None, **fields: Any) -> Dict[str, Any]:
        body = _drop_none({**(input or {}), **fields})
        return await self._c.request("POST", _path(self._id, "action"), json=body, timeout=_ACTION_TIMEOUT_S)

    async def screenshot(self) -> Dict[str, Any]:
        return await self._c.request("POST", _path(self._id, "screenshot"), json={}, timeout=_SCREENSHOT_TIMEOUT_S)

    async def screenshot_png(self) -> bytes:
        return png_bytes(await self.screenshot())

    async def click(self, x: int, y: int, button: str = "left", double: bool = False,
                    modifiers: Optional[str] = None, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action=_click_action(button, double), coordinate=[x, y], text=modifiers, screenshot=screenshot)

    async def move_mouse(self, x: int, y: int, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action="mouse_move", coordinate=[x, y], screenshot=screenshot)

    async def drag(self, start: Tuple[int, int], end: Tuple[int, int], screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action="left_click_drag", start_coordinate=list(start), coordinate=list(end), screenshot=screenshot)

    async def scroll(self, direction: str, amount: int = 3, at: Optional[Tuple[int, int]] = None,
                     screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action="scroll", scroll_direction=direction, scroll_amount=amount,
                                 coordinate=list(at) if at else None, screenshot=screenshot)

    async def type(self, text: str, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action="type", text=text, screenshot=screenshot)

    async def key(self, keys: str, screenshot: Optional[bool] = None) -> Dict[str, Any]:
        return await self.action(action="key", text=keys, screenshot=screenshot)

    async def cursor_position(self) -> Dict[str, int]:
        return (await self.action(action="cursor_position"))["cursor"]


__all__: List[str] = ["SandboxComputer", "AsyncSandboxComputer", "ComputerActionName", "png_bytes"]
