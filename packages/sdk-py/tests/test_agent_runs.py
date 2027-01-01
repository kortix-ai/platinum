"""sandbox.agents over httpx's mock transport, sync and async: what it sends, and that a dropped
stream continues at the cursor. The same cases as sdk-ts/test/agent-runs.test.ts."""

import asyncio
import json

import httpx
import pytest

from platinum import AsyncPlatinum, AsyncSandbox, NotFoundError, Platinum, Sandbox


def _ev(seq, **e):
    return {"seq": seq, "at": "t", "cursor": seq * 100, **e}


LOG = [_ev(1, type="status", status="running"), _ev(2, type="message", role="user", text="go"),
       _ev(3, type="message", role="assistant", text="done"), _ev(4, type="status", status="completed")]


def _routes(calls, per_connection):
    def handle(req):
        path = req.url.raw_path.decode()
        calls.append((req.method, path, json.loads(req.content) if req.content else None))
        if "run_gone" in path:
            return httpx.Response(404, json={"error": "no such agent run", "code": "agent_run_not_found"})
        if req.url.path.endswith("/events"):
            rest = [e for e in LOG if e["cursor"] > int(req.url.params["after"])][:per_connection]
            body = ": keepalive\n\n" + "".join(f"event: {e['type']}\nid: {e['cursor']}\ndata: {json.dumps(e)}\n\n" for e in rest)
            return httpx.Response(200, text=body, headers={"content-type": "text/event-stream"})
        return httpx.Response(200, json={"id": "run_1", "status": "completed"})
    return httpx.MockTransport(handle)


class _Sync:
    def __init__(self, calls, per_connection):
        c = Platinum(token="t", api_url="http://t")
        c._http = httpx.Client(transport=_routes(calls, per_connection))
        self.agents = Sandbox(c, "sbx_1").agents

    def drive(self):
        run = self.agents.start("go", agent="codex", idle_timeout_s=60)
        run.send("more")
        run.cancel()

    def events(self, run_id):
        return list(self.agents.get(run_id).events())


class _Async:
    def __init__(self, calls, per_connection):
        c = AsyncPlatinum(token="t", api_url="http://t")
        c._http = httpx.AsyncClient(transport=_routes(calls, per_connection))
        self.agents = AsyncSandbox(c, "sbx_1").agents

    def drive(self):
        async def go():
            run = await self.agents.start("go", agent="codex", idle_timeout_s=60)
            await run.send("more")
            await run.cancel()
        asyncio.run(go())

    def events(self, run_id):
        async def go():
            return [e async for e in (await self.agents.get(run_id)).events()]
        return asyncio.run(go())


@pytest.mark.parametrize("client", [_Sync, _Async])
def test_start_send_cancel(client):
    calls = []
    client(calls, 9).drive()
    assert calls == [
        ("POST", "/v1/sandboxes/sbx_1/agent-runs", {"prompt": "go", "agent": "codex", "idle_timeout_s": 60}),
        ("POST", "/v1/sandboxes/sbx_1/agent-runs/run_1/messages", {"text": "more"}),
        ("POST", "/v1/sandboxes/sbx_1/agent-runs/run_1/cancel", {}),
    ]


@pytest.mark.parametrize("client", [_Sync, _Async])
def test_events_continue_behind_the_last_one(client):
    calls = []
    assert client(calls, 1).events("run_1") == LOG
    assert [p.split("?")[1] for _, p, _ in calls[1:]] == ["after=0", "after=100", "after=200", "after=300"]


@pytest.mark.parametrize("client", [_Sync, _Async])
def test_a_missing_run_is_an_error_not_a_retry(client):
    calls = []
    with pytest.raises(NotFoundError):
        client(calls, 1).events("run_gone")
    assert len(calls) == 1
