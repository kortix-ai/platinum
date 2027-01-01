"""EXPERIMENTAL. Agent runs: a coding agent working in a sandbox::

    run = sbx.agents.start("Fix the failing test", agent="claude-code")
    for ev in run.events():
        if ev["type"] == "message" and ev["role"] == "assistant":
            print(ev["text"])
        if ev["type"] == "tool_call":
            run.send("Also update the changelog")

Events are the API's JSON objects as they are: ``type`` is ``status``,
``message``, ``tool_call``, ``tool_result``, ``usage`` or ``error``, and ``raw``
is the agent's own event. The log is kept in the sandbox, so a stream resumes
exactly where it stopped and one opened late still starts at the first event.

Both the sync and the async (``platinum.aio``) surfaces live here.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import TYPE_CHECKING, Any, AsyncIterator, Dict, Iterator, List, Optional

import httpx

from . import PlatinumConnectionError, _compact, _error_from_response, _resource_id_segment, _SSEFrames

if TYPE_CHECKING:
    from . import Platinum, Sandbox
    from .aio import AsyncPlatinum, AsyncSandbox

_ENDED = ("completed", "failed", "cancelled")
_MAX_FAILURES = 5
#: The server ends a connection after 30 minutes and sends a keepalive every 15 s.
_TIMEOUT = httpx.Timeout(30.0, read=60.0)


def _runs_route(sandbox_id: str) -> str:
    return f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}/agent-runs"


def _start_body(prompt: str, agent: Optional[str], model: Optional[str], cwd: Optional[str],
                idle_timeout_s: Optional[int]) -> Dict[str, Any]:
    return _compact({"prompt": prompt, "agent": agent, "model": model, "cwd": cwd, "idle_timeout_s": idle_timeout_s})


class _Follower:
    """What the sync and async event loops share: the cursor, the end, the retry budget."""

    def __init__(self, route: str, after: int) -> None:
        self.route = route
        self.after = after
        self.failures = 0
        self.ended = False
        self.why = "the stream closed"
        self.frames = _SSEFrames()

    def opened(self) -> None:
        self.frames = _SSEFrames()
        self.why = "the stream closed"

    def feed(self, line: str) -> Optional[Dict[str, Any]]:
        frame = self.frames.feed(line)
        if frame is None or not frame[1]:
            return None
        event: Dict[str, Any] = json.loads(frame[1])
        if event.get("type") == "stream_error":
            self.why = str(event.get("error"))
            return None
        self.failures = 0
        self.after = int(event["cursor"])
        self.ended = event.get("type") == "status" and event.get("status") in _ENDED
        return event

    def backoff(self) -> float:
        self.failures += 1
        if self.failures > _MAX_FAILURES:
            raise PlatinumConnectionError(None, f"GET {self.route} kept dropping at cursor {self.after}: {self.why}")
        return float(min(0.25 * 2 ** (self.failures - 1), 5.0))


class AgentRun:
    """A handle on one agent run, from ``sandbox.agents.start()`` or ``.get()``."""

    def __init__(self, client: "Platinum", sandbox_id: str, run_id: str):
        self._c = client
        self.id = run_id
        self._route = f"{_runs_route(sandbox_id)}/{_resource_id_segment(run_id, 'agent run id')}"

    def info(self) -> Dict[str, Any]:
        """The run's ``status``, ``usage``, ``error`` and the agent's ``session_id``."""
        r: Dict[str, Any] = self._c.request("GET", self._route)
        return r

    def send(self, text: str) -> Dict[str, Any]:
        """Give the working agent another message. It takes it up between two steps, without stopping."""
        r: Dict[str, Any] = self._c.request("POST", f"{self._route}/messages", json={"text": text})
        return r

    def cancel(self) -> Dict[str, Any]:
        """Stop the agent and the commands it is running."""
        r: Dict[str, Any] = self._c.request("POST", f"{self._route}/cancel", json={})
        return r

    def events(self, after: int = 0) -> Iterator[Dict[str, Any]]:
        """Follow the run to its end, from the first event or behind a ``cursor``. With
        ``idle_timeout_s``, an ``idle`` run is one waiting for you: ``send()`` or ``break``."""
        f = _Follower(f"{self._route}/events", after)
        while True:
            f.opened()
            try:
                with self._c._http.stream("GET", self._c.api_url + f.route, params={"after": f.after}, timeout=_TIMEOUT) as r:
                    if r.status_code >= 500:
                        f.why = f"HTTP {r.status_code}"
                    elif r.status_code >= 400:
                        r.read()
                        raise _error_from_response("GET", f.route, r.status_code, _body(r))
                    else:
                        for line in r.iter_lines():
                            event = f.feed(line)
                            if event is not None:
                                yield event
                                if f.ended:
                                    return
            except httpx.HTTPError as e:
                f.why = str(e) or type(e).__name__
            time.sleep(f.backoff())

    def wait(self) -> Dict[str, Any]:
        """Wait for the run to end; returns ``info()``."""
        for _ in self.events():
            pass
        return self.info()


class _SandboxAgents:
    """``sandbox.agents``. EXPERIMENTAL: the routes answer 404 for an organization without it."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def start(self, prompt: str, agent: Optional[str] = None, model: Optional[str] = None,
              cwd: Optional[str] = None, idle_timeout_s: Optional[int] = None) -> AgentRun:
        """Start an agent on a prompt. The sandbox must be running and hold the agent and a key for it.

        ``agent`` is ``claude-code``, ``codex``, ``opencode`` or ``pi`` (default: the default agent of the
        sandbox's agent profile). ``model`` defaults to the profile's, else the agent's own; OpenCode and
        PI take ``provider/model``. ``cwd`` defaults to ``/workspace``. ``idle_timeout_s`` keeps the run
        open that long after the agent finishes, for another ``send()``; by default it ends with the work."""
        r = self._c.request("POST", _runs_route(self._id), json=_start_body(prompt, agent, model, cwd, idle_timeout_s))
        return AgentRun(self._c, self._id, r["id"])

    # typing.List: `list` is shadowed by this method in the class body.
    def list(self) -> List[Dict[str, Any]]:
        """The newest 50 runs, newest first."""
        runs: List[Dict[str, Any]] = self._c.request("GET", _runs_route(self._id))["data"]
        return runs

    def get(self, run_id: str) -> AgentRun:
        """A run by its id. Raises ``NotFoundError`` when this sandbox has no such run."""
        run = AgentRun(self._c, self._id, run_id)
        run.info()
        return run


class AsyncAgentRun:
    """Async twin of :class:`AgentRun`."""

    def __init__(self, client: "AsyncPlatinum", sandbox_id: str, run_id: str):
        self._c = client
        self.id = run_id
        self._route = f"{_runs_route(sandbox_id)}/{_resource_id_segment(run_id, 'agent run id')}"

    async def info(self) -> Dict[str, Any]:
        r: Dict[str, Any] = await self._c.request("GET", self._route)
        return r

    async def send(self, text: str) -> Dict[str, Any]:
        r: Dict[str, Any] = await self._c.request("POST", f"{self._route}/messages", json={"text": text})
        return r

    async def cancel(self) -> Dict[str, Any]:
        r: Dict[str, Any] = await self._c.request("POST", f"{self._route}/cancel", json={})
        return r

    async def events(self, after: int = 0) -> AsyncIterator[Dict[str, Any]]:
        f = _Follower(f"{self._route}/events", after)
        while True:
            f.opened()
            try:
                async with self._c._http.stream("GET", self._c.api_url + f.route, params={"after": f.after}, timeout=_TIMEOUT) as r:
                    if r.status_code >= 500:
                        f.why = f"HTTP {r.status_code}"
                    elif r.status_code >= 400:
                        await r.aread()
                        raise _error_from_response("GET", f.route, r.status_code, _body(r))
                    else:
                        async for line in r.aiter_lines():
                            event = f.feed(line)
                            if event is not None:
                                yield event
                                if f.ended:
                                    return
            except httpx.HTTPError as e:
                f.why = str(e) or type(e).__name__
            await asyncio.sleep(f.backoff())

    async def wait(self) -> Dict[str, Any]:
        async for _ in self.events():
            pass
        return await self.info()


class _AsyncSandboxAgents:
    """Async twin of ``sandbox.agents``."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def start(self, prompt: str, agent: Optional[str] = None, model: Optional[str] = None,
                    cwd: Optional[str] = None, idle_timeout_s: Optional[int] = None) -> AsyncAgentRun:
        r = await self._c.request("POST", _runs_route(self._id), json=_start_body(prompt, agent, model, cwd, idle_timeout_s))
        return AsyncAgentRun(self._c, self._id, r["id"])

    async def list(self) -> List[Dict[str, Any]]:
        runs: List[Dict[str, Any]] = (await self._c.request("GET", _runs_route(self._id)))["data"]
        return runs

    async def get(self, run_id: str) -> AsyncAgentRun:
        run = AsyncAgentRun(self._c, self._id, run_id)
        await run.info()
        return run


def _body(r: httpx.Response) -> Any:
    try:
        return r.json()
    except ValueError:
        return r.text
