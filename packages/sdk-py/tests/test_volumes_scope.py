"""A temporary volume's heartbeat across close() and scope exit."""
import asyncio

import httpx
import pytest

from platinum import AsyncPlatinum, Platinum, VolumeBusyError

VOL = {"id": "vol_01J0000000000000000000000A", "name": "data", "temporary": False, "head_commit_id": "vc_1"}


def _busy_temp(r: httpx.Request) -> httpx.Response:
    if r.method == "POST" and r.url.path == "/v1/volumes":
        return httpx.Response(201, json={**VOL, "temporary": True})
    if r.method == "DELETE":
        return httpx.Response(409, json={"code": "volume_busy", "error": "mounted", "mounts": []})
    return httpx.Response(200, json={})


def test_close_refused_keeps_the_heartbeat_but_leaving_with_stops_it():
    dn = Platinum(token="t", api_url="http://t", transport=httpx.MockTransport(_busy_temp))
    vol = dn.volumes.temp()
    with pytest.raises(VolumeBusyError):
        vol.close()
    assert vol._hb_stop is not None  # still beating: detach, then close again
    with pytest.raises(VolumeBusyError):
        with vol:
            pass
    assert vol._hb_stop is None  # out of scope: nobody can close it again


def test_async_leaving_with_stops_the_heartbeat_when_the_close_is_refused():
    async def run():
        async with AsyncPlatinum(token="t", api_url="http://t", transport=httpx.MockTransport(_busy_temp)) as dn:
            holder = dn.volumes.temp()
            with pytest.raises(VolumeBusyError):
                async with holder as vol:
                    assert vol._hb is not None
            assert vol._hb is None
    asyncio.run(run())
