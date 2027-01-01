"""Which failed requests the client sends again, and how long it waits.
Sync and async clients share one policy (_retry.py); both are exercised."""

import asyncio
from typing import Any, Callable, List

import httpx
import pytest

from platinum import ConflictError, Platinum, PlatinumError, RateLimitError, ServerError
from platinum._retry import REFUSED_BEFORE_CREATE, is_create_post, runtime
from platinum.aio import AsyncPlatinum

BUSY = {"error": "the volume at /data is being pulled", "code": "volume_busy", "retryable": True}


@pytest.fixture(autouse=True)
def fake_clock(monkeypatch: pytest.MonkeyPatch) -> List[float]:
    """Sleeps advance a fake clock at once and are recorded."""
    clock = [0.0]
    slept: List[float] = []

    def sleep(s: float) -> None:
        slept.append(s)
        clock[0] += s

    async def asleep(s: float) -> None:
        sleep(s)

    monkeypatch.setattr(runtime, "now", lambda: clock[0])
    monkeypatch.setattr(runtime, "random", lambda: 1.0)
    monkeypatch.setattr(runtime, "sleep", sleep)
    monkeypatch.setattr(runtime, "asleep", asleep)
    return slept


def server(answers: List[Callable[[], httpx.Response]]):
    bodies: List[bytes] = []

    def handler(req: httpx.Request) -> httpx.Response:
        bodies.append(req.read())
        return answers[min(len(bodies) - 1, len(answers) - 1)]()
    return handler, bodies


def j(status: int, body: Any, headers: Any = None) -> Callable[[], httpx.Response]:
    return lambda: httpx.Response(status, json=body, headers=headers or {})


def sync(handler: Any, **kw: Any) -> Platinum:
    return Platinum(token="t", api_url="http://x", transport=httpx.MockTransport(handler), **kw)


def call_async(handler: Any, method: str, path: str, **kw: Any) -> Any:
    async def go() -> Any:
        async with AsyncPlatinum(token="t", api_url="http://x", transport=httpx.MockTransport(handler)) as c:
            return await c.request(method, path, **kw)
    return asyncio.run(go())


def test_retryable_409_is_retried_until_it_succeeds_with_the_same_body(fake_clock: List[float]) -> None:
    h, bodies = server([j(409, BUSY), j(409, BUSY), j(200, {"ok": True})])
    assert sync(h).request("PUT", "/v1/sandboxes/sbx_1/files", content=b"hello") == {"ok": True}
    assert bodies == [b"hello"] * 3
    assert fake_clock == pytest.approx([0.1, 0.2])  # min(0.1 s * 2^n, 10 s) at full jitter


def test_async_client_retries_the_same_way(fake_clock: List[float]) -> None:
    h, bodies = server([j(409, BUSY), j(409, BUSY), j(200, {"ok": True})])
    assert call_async(h, "PUT", "/v1/x", content=b"hello") == {"ok": True}
    assert len(bodies) == 3
    assert fake_clock == pytest.approx([0.1, 0.2])


def test_retryable_false_is_never_retried_and_the_header_wins() -> None:
    h, bodies = server([j(503, {"retryable": False}), j(200, {})])
    with pytest.raises(ServerError):
        sync(h).request("GET", "/v1/x")
    assert len(bodies) == 1
    h, bodies = server([j(409, BUSY, {"should-retry": "false"}), j(200, {})])
    with pytest.raises(ConflictError):
        sync(h).request("GET", "/v1/x")
    assert len(bodies) == 1


def test_plain_409_is_not_retried_and_503_without_a_signal_is() -> None:
    h, bodies = server([j(409, {"code": "name_conflict"}), j(200, {})])
    with pytest.raises(ConflictError):
        sync(h).request("POST", "/v1/sandboxes", json={"name": "a"})
    assert len(bodies) == 1
    h, bodies = server([j(503, {"code": "unavailable"}), j(200, {"ok": True})])
    assert sync(h).request("POST", "/v1/x", json={}) == {"ok": True}
    assert len(bodies) == 2


def test_502_is_retried_on_get_not_on_post() -> None:
    h, bodies = server([j(502, {}), j(200, {})])
    with pytest.raises(ServerError):
        sync(h).request("POST", "/v1/x", json={})
    assert len(bodies) == 1
    h, bodies = server([j(502, {}), j(200, {})])
    sync(h).request("GET", "/v1/x")
    assert len(bodies) == 2


def test_retry_after_is_the_wait(fake_clock: List[float]) -> None:
    h, _ = server([j(429, {}, {"retry-after": "3"}), j(200, {})])
    sync(h).request("GET", "/v1/x")
    assert fake_clock == [3.0]


def test_the_request_timeout_cuts_retries_short(fake_clock: List[float]) -> None:
    h, bodies = server([j(429, {}, {"retry-after": "2"})])
    with pytest.raises(RateLimitError):
        sync(h).request("GET", "/v1/x", timeout=5.0)
    assert fake_clock == [2.0, 2.0]  # a third 2 s wait would pass the 5 s deadline
    assert len(bodies) == 3


def test_attempt_limit_default_3_and_0_disables() -> None:
    h, bodies = server([j(409, BUSY)])
    with pytest.raises(ConflictError) as e:
        sync(h).request("GET", "/v1/x")
    assert e.value.code == "volume_busy" and len(bodies) == 4
    h, bodies = server([j(409, BUSY)])
    with pytest.raises(PlatinumError):
        sync(h, retries=0).request("GET", "/v1/x")
    assert len(bodies) == 1
    for bad in (-1, 1.5, True):
        with pytest.raises(ValueError):
            sync(h, retries=bad)


def test_a_one_shot_stream_body_gets_one_attempt() -> None:
    h, bodies = server([j(409, BUSY), j(200, {})])
    with pytest.raises(ConflictError):
        sync(h).request("PUT", "/v1/x", content=iter([b"x"]))
    assert len(bodies) == 1


def test_a_connection_that_never_opened_is_retried_on_post_a_reset_is_not() -> None:
    n = [0]

    def refused(req: httpx.Request) -> httpx.Response:
        n[0] += 1
        if n[0] == 1:
            raise httpx.ConnectError("connection refused", request=req)
        return httpx.Response(200, json={"ok": True})
    assert sync(refused).request("POST", "/v1/x", json={}) == {"ok": True}
    assert n[0] == 2

    m = [0]

    def reset(req: httpx.Request) -> httpx.Response:
        m[0] += 1
        raise httpx.ReadError("connection reset", request=req)
    with pytest.raises(PlatinumError):
        sync(reset).request("POST", "/v1/x", json={})
    assert m[0] == 1


# A create's 503 (is_create_post): sent again only when the server said nothing was made. Every 503 carries a
# code; some follow the save, and a create sent again after one of them made a second sandbox or browser.
SAVED = {"error": "committed, then failed to answer", "sandbox_id": "sbx_1"}


@pytest.mark.parametrize("code,call", [
    ("tcp_ports_exhausted", lambda c: c.sandboxes.create(template="t", expose=[{"port": 22, "protocol": "tcp"}])),
    ("unavailable", lambda c: c.sandboxes.create(template="t")),
    ("browser_not_ready", lambda c: c.browsers.create()),
    ("no_capacity", lambda c: c.sandboxes.create(template="t")),
])
def test_a_create_503_that_may_follow_the_save_is_sent_once(fake_clock: List[float], code: str, call: Any) -> None:
    h, bodies = server([j(503, {**SAVED, "code": code})])
    with pytest.raises(PlatinumError) as e:
        call(sync(h))
    assert (e.value.status, e.value.code) == (503, code)
    assert len(bodies) == 1
    assert fake_clock == []


@pytest.mark.parametrize("code", sorted(REFUSED_BEFORE_CREATE))
def test_a_create_refused_before_anything_was_made_is_sent_again(code: str) -> None:
    h, bodies = server([j(503, {"code": code, "error": "refused"}), j(201, {"id": "sbx_1", "state": "running", "host_id": "h"})])
    assert sync(h).sandboxes.create(template="t").id == "sbx_1"
    assert len(bodies) == 2


def test_async_create_503_unavailable_is_sent_once() -> None:
    h, bodies = server([j(503, {**SAVED, "code": "unavailable"})])
    with pytest.raises(PlatinumError):
        call_async(h, "POST", "/v1/sandboxes", json={"template": "t"})
    assert len(bodies) == 1


@pytest.mark.parametrize("call,made", [
    (lambda c: c.sandboxes.create(template="t"), {"id": "sbx_1", "state": "running", "host_id": "h"}),
    (lambda c: c.browsers.create(), {"id": "brw_1", "status": "running"}),
])
def test_a_database_failure_before_a_creates_commit_is_sent_again_and_succeeds(call: Any, made: Any) -> None:
    before = j(503, {"code": "unavailable", "error": "database connection reset, retry (before the create was saved)", "retryable": True},
               {"should-retry": "true"})
    h, bodies = server([before, j(201, made)])
    out = call(sync(h))
    assert (out.id if hasattr(out, "id") else out["id"]) == made["id"]
    assert len(bodies) == 2


def test_a_create_route_the_api_does_not_track_yet_keeps_the_old_rule() -> None:
    h, bodies = server([j(503, {"code": "unavailable", "error": "database connection reset, retry"}), j(201, {"id": "vol_1", "name": "v"})])
    sync(h).volumes.create("v")
    assert len(bodies) == 2


def test_a_create_503_marked_retryable_is_sent_again() -> None:
    h, bodies = server([j(503, {"code": "unavailable", "error": "x"}, {"should-retry": "true"}), j(201, {"id": "brw_1", "status": "running"})])
    sync(h).browsers.create()
    assert len(bodies) == 2


def test_a_post_that_makes_nothing_keeps_the_old_rule() -> None:
    h, bodies = server([j(503, {"code": "unavailable", "error": "x"}), j(200, {"ok": True})])
    assert sync(h).request("POST", "/v1/sandboxes/sbx_1/exec", json={"cmd": ["true"]}) == {"ok": True}
    assert len(bodies) == 2


def test_is_create_post_matches_the_routes_that_make_something() -> None:
    for p in ["/v1/sandboxes", "/v1/sandboxes/from-snapshot", "/v1/sandboxes/sbx_1/fork", "/v1/sandboxes/sbx_1/clone",
              "/v1/browsers", "/v1/browsers/profiles", "/v1/volumes", "/v1/volumes/vol_1/fork", "/v1/templates/from-spec",
              "/v1/webhooks", "/v1/secrets", "/v1/workers/w/versions"]:
        assert is_create_post("POST", p), p
    for m, p in [("POST", "/v1/sandboxes/sbx_1/exec"), ("POST", "/v1/browsers/brw_1/pause"), ("GET", "/v1/sandboxes"),
                 ("POST", "/v1/volumes/vol_1/commit")]:
        assert not is_create_post(m, p), (m, p)
