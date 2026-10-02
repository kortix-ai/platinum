"""A volume file read whose body breaks or ends short (the gateway's host agent
restarting mid-download) is read again or fails: a short file is never
returned as the whole one."""

import asyncio

import httpx
import pytest

from platinum import AsyncPlatinum, Platinum, PlatinumConnectionError

VOL = {"id": "vol_01J0000000000000000000000A", "name": "data", "temporary": False, "head_commit_id": "vc_1"}
FILE = bytes((i * 31) & 0xFF for i in range(300_000))


class Broken(httpx.SyncByteStream, httpx.AsyncByteStream):
    def __init__(self, part: bytes):
        self.part = part

    def __iter__(self):
        yield self.part
        raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")

    async def __aiter__(self):
        yield self.part
        raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")


def server(answers):
    """Each content GET takes the next answer: 'ok', 'broken' or 'short'."""
    reads = []

    def h(req: httpx.Request) -> httpx.Response:
        if not req.url.path.endswith("/files/content"):
            return httpx.Response(200, json=VOL)
        how = answers[len(reads)]
        reads.append(how)
        hdrs = {"x-pt-commit": "vc_9", "x-pt-content-length": str(len(FILE))}
        if how == "broken":
            return httpx.Response(200, headers=hdrs, stream=Broken(FILE[:100_000]))
        return httpx.Response(200, headers=hdrs, content=FILE if how == "ok" else FILE[:100_000])

    return reads, httpx.MockTransport(h)


@pytest.mark.parametrize("answers,whole", [
    (["broken", "short", "ok"], True),
    (["broken", "short", "broken"], False),
])
def test_sync_read_never_returns_a_short_file(answers, whole, monkeypatch):
    monkeypatch.setattr("platinum._volumes.time.sleep", lambda s: None)
    reads, transport = server(answers)
    vol = Platinum(token="t", api_url="http://t", transport=transport).volumes.get("data")
    if whole:
        assert vol.files.read("/f") == FILE
    else:
        with pytest.raises(PlatinumConnectionError):
            vol.files.read("/f")
    assert reads == answers


def test_async_read_never_returns_a_short_file(monkeypatch):
    async def no_sleep(s):
        return None
    monkeypatch.setattr("platinum._volumes.asyncio.sleep", no_sleep)
    reads, transport = server(["short", "broken", "short"])

    async def go():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=transport) as pt:
            vol = await pt.volumes.get("data")
            with pytest.raises(PlatinumConnectionError):
                await vol.files.read("/f")
    asyncio.run(go())
    assert reads == ["short", "broken", "short"]
