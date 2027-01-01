"""``resume=True`` on exec, sh and run_code adds ``?resume=true`` (the API starts a
stopped sandbox first) and nothing else; without it the URL is unchanged."""

import asyncio

import httpx

from platinum import AsyncPlatinum, Platinum, Sandbox
from platinum.aio import AsyncSandbox

SBX = "sbx_01J0000000000000000000000A"


def transport(seen):
    def h(req: httpx.Request) -> httpx.Response:
        seen.append(str(req.url.path) + (("?" + req.url.query.decode()) if req.url.query else ""))
        return httpx.Response(200, json={"result": {"stdout": "ok\n", "exit_code": 0}, "stdout": "ok\n", "exit_code": 0})
    return httpx.MockTransport(h)


EXPECTED = [
    f"/v1/sandboxes/{SBX}/exec",
    f"/v1/sandboxes/{SBX}/exec?resume=true",
    f"/v1/sandboxes/{SBX}/exec?resume=true",
    f"/v1/sandboxes/{SBX}/run-code?resume=true",
]


def test_sync_resume_option():
    seen = []
    c = Platinum(token="tok", api_url="http://t", transport=transport(seen))
    s = Sandbox(c, SBX)
    s.exec("echo ok")
    s.exec(["echo", "ok"], resume=True)
    s.sh("echo ok", resume=True)
    s.run_code("print(1)", resume=True)
    assert seen == EXPECTED


def test_async_resume_option():
    seen = []

    async def go():
        c = AsyncPlatinum(token="tok", api_url="http://t", transport=transport(seen))
        s = AsyncSandbox(c, SBX)
        await s.exec("echo ok")
        await s.exec(["echo", "ok"], resume=True)
        await s.sh("echo ok", resume=True)
        await s.run_code("print(1)", resume=True)

    asyncio.run(go())
    assert seen == EXPECTED
