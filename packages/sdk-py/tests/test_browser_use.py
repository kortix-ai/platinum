"""Offline tests for platinum.browser_use, the browser-use 1.0 adapter.

Every request goes to FakeBrowsers through httpx.MockTransport, which answers as Platinum's browsers API does and
records each call. The browser-use side is the real browser_use.Browser, which validates its options when it is made;
nothing here starts its daemon or opens a connection (verify/giga/checks_browsers_browser_use.py does, on a live API).
Skipped when browser-use is not installed.
"""

from __future__ import annotations

import asyncio
import json
import logging
import subprocess
import sys
from typing import Any, Optional

from http import HTTPStatus

import httpx
import pytest

pytest.importorskip("browser_use")

from websockets.asyncio.server import serve  # noqa: E402  (installed with browser-use)

from browser_use import Browser  # noqa: E402

import platinum.browser_use as pbu  # noqa: E402
from platinum import ConflictError, PlatinumError, PlatinumTimeoutError, ServerError  # noqa: E402
from platinum.aio import AsyncPlatinum  # noqa: E402
from platinum.browser_use import PlatinumBrowser, dashboard_url  # noqa: E402

API = "https://api-dev.example.test"
TOKEN = "t0k3n-hmac-credential-0123456789abcdef"  # the HMAC in a CDP URL's query: never printed or logged
CREATE_URL = "wss://3000-sbx_1.example.test/?t=create-url-not-used"
MINTED_URL = f"wss://3000-sbx_1.example.test/?t={TOKEN}"


def run(coro: Any) -> Any:
    return asyncio.run(coro)


class FakeBrowsers:
    """Platinum's /v1/browsers, in memory: one browser per create, its calls in `calls`."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, Any]] = []
        self.requests: list[httpx.Request] = []
        self.status: dict[str, str] = {}
        self.meta: dict[str, dict[str, str]] = {}
        #: The CDP URLs of each browser that still work: a mint with rotate=True ends every earlier one.
        self.live: dict[str, set[str]] = {}
        self.mints = 0
        #: (method, path suffix) -> a response to answer instead.
        self.fail: dict[tuple[str, str], httpx.Response] = {}
        #: (started, release): a DELETE sets `started`, then waits for `release` before it answers.
        self.hold_delete: Optional[tuple[asyncio.Event, asyncio.Event]] = None
        #: The same for the create, which makes its browser only once released.
        self.hold_create: Optional[tuple[asyncio.Event, asyncio.Event]] = None
        #: The create makes its browser, then the client's read times out before the answer.
        self.create_times_out = False

    def client(self) -> AsyncPlatinum:
        return AsyncPlatinum(token="tok", api_url=API, transport=httpx.MockTransport(self.handler), retries=0)

    def paths(self) -> list[str]:
        return [f"{m} {p}" for m, p, _ in self.calls]

    def body(self, method: str, suffix: str, n: int = 0) -> Any:
        return [b for m, p, b in self.calls if m == method and p.endswith(suffix)][n]

    async def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        path = req.url.path
        self.calls.append((req.method, path, body))
        self.requests.append(req)
        if req.method == "DELETE" and self.hold_delete:
            started, release = self.hold_delete
            started.set()
            await release.wait()
        if req.method == "POST" and path == "/v1/browsers" and self.hold_create:
            started, release = self.hold_create
            started.set()
            await release.wait()
        for (method, suffix), answer in self.fail.items():
            if req.method == method and path.endswith(suffix):
                return answer
        if req.method == "POST" and path == "/v1/browsers":
            self.status["brw_1"] = "running"
            self.meta["brw_1"] = (body or {}).get("metadata") or {}
            self.live["brw_1"] = {CREATE_URL}
            if self.create_times_out:
                raise httpx.ReadTimeout("timed out", request=req)
            return httpx.Response(201, json={
                "id": "brw_1", "status": "running", "sandbox_id": "sbx_1", "cdp_url": CREATE_URL,
                "cdp_url_expires_at": "2026-12-03T13:00:00Z", "cdp_access": (body or {}).get("cdp_access", "full")})
        if req.method == "GET" and path == "/v1/browsers":
            want = {k[len("metadata["):-1]: v for k, v in req.url.params.items() if k.startswith("metadata[")}
            rows = [{"id": b, "status": s, "metadata": self.meta.get(b, {})} for b, s in self.status.items()
                    if want.items() <= self.meta.get(b, {}).items()]
            return httpx.Response(200, json={"rows": rows, "total": len(rows), "has_more": False})
        bid = path.split("/")[3] if path.count("/") >= 3 else ""
        if bid not in self.status:
            return httpx.Response(404, json={"code": "not_found", "error": "not found"})
        if req.method == "POST" and path.endswith("/cdp-url"):
            # As apps/api/src/browsers/service.ts cdpUrl: a rotation needs a running browser; a plain mint also
            # works while paused (connecting then wakes the browser).
            if self.status[bid] not in (("running",) if (body or {}).get("rotate") else ("running", "paused", "pausing")):
                return httpx.Response(409, json={"code": "browser_not_running",
                                                 "error": "rotating the CDP URL needs a running browser"})
            self.mints += 1
            url = MINTED_URL if self.mints == 1 else f"wss://3000-sbx_1.example.test/?t=rotated-{self.mints}"
            if (body or {}).get("rotate"):
                self.live[bid] = set()
            self.live.setdefault(bid, set()).add(url)
            return httpx.Response(200, json={"cdp_url": url, "expires_at": "2026-12-03T14:00:00Z"})
        if req.method == "POST" and path.endswith("/save-profile"):
            return httpx.Response(200, json={"profile_id": body["profile_id"], "cookie_count": 3, "origins": ["https://a.test"]})
        if req.method == "POST" and path.endswith("/pause"):
            if self.status[bid] != "running":
                return httpx.Response(409, json={"code": "browser_not_running", "error": "the browser is not running"})
            self.status[bid] = "paused"
            return httpx.Response(200, json={"id": bid, "status": "paused"})
        if req.method == "DELETE":
            del self.status[bid]
            self.live.pop(bid, None)
            return httpx.Response(200, json={"id": bid, "status": "deleted"})
        if req.method == "GET":
            return httpx.Response(200, json={"id": bid, "status": self.status[bid]})
        return httpx.Response(400, json={"code": "bad_request", "error": f"unexpected {req.method} {path}"})


REAL_WAIT_FOR_CDP = pbu.wait_for_cdp


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeBrowsers:
    """The browsers API, and a CDP URL that answers at once (the real wait is tested on a real socket below)."""
    f = FakeBrowsers()

    async def answers(url: str, timeout: float = pbu.CDP_READY_TIMEOUT_S) -> float:
        f.calls.append(("CDP", url, None))
        return 0.25
    monkeypatch.setattr(pbu, "wait_for_cdp", answers)
    return f


async def _session(fake: FakeBrowsers, **kw: Any) -> tuple[PlatinumBrowser, Browser]:
    pb = PlatinumBrowser(client=fake.client(), **kw)
    async with pb as browser:
        assert fake.status == {"brw_1": "running"}  # nothing ends while the block runs
        return pb, browser


# ── lifecycle ──

def test_create_mints_a_url_for_the_run_and_exit_deletes(fake: FakeBrowsers) -> None:
    pb, browser = run(_session(fake, headful=True, proxy={"type": "managed", "country": "DE"}, region="eu",
                               idle_timeout_minutes=0, name="bu", ttl_seconds=7200))
    assert fake.paths() == ["POST /v1/browsers", "POST /v1/browsers/brw_1/cdp-url", f"CDP {MINTED_URL}",
                            "DELETE /v1/browsers/brw_1"]
    assert pb.cdp_ready_s == 0.25  # browser-use got the URL only once it answered
    assert fake.body("POST", "/v1/browsers") == {
        "name": "bu", "headful": True, "proxy": {"type": "managed", "country": "DE"}, "region": "eu", "idle_timeout_minutes": 0,
        "max_duration_minutes": 130, "on_expire": "delete", "metadata": {"platinum_browser_use": pb.tag}}
    assert fake.requests[0].headers["idempotency-key"] == f"platinum-browser-use-{pb.tag}"
    assert fake.body("POST", "/cdp-url") == {"ttl_seconds": 7200, "rotate": True}
    # a real browser-use 1.0 Browser on the minted URL, not the create's 1-hour one
    assert type(browser) is Browser and browser.kind == "cdp" and browser.cdp_url == MINTED_URL
    assert not browser.use_cloud and not browser.local
    assert pb.id == "brw_1" and "cdp_url" not in pb.info and pb.info["sandbox_id"] == "sbx_1"
    assert fake.status == {}


def test_the_minted_url_ends_the_creates_own(fake: FakeBrowsers) -> None:
    async def go() -> set[str]:
        async with PlatinumBrowser(client=fake.client()):
            return set(fake.live["brw_1"])
    assert run(go()) == {MINTED_URL}  # the create's 1-hour URL died with the rotation


def test_each_browser_gets_a_tag_and_a_key_of_its_own() -> None:
    a, b = PlatinumBrowser(token="t", api_url=API), PlatinumBrowser(token="t", api_url=API)
    assert a.tag != b.tag and len(a.tag) == 24
    assert a._create["idempotency_key"] != b._create["idempotency_key"]


def test_default_ttl_is_an_hour_and_browser_options_reach_browser_use(fake: FakeBrowsers) -> None:
    _, browser = run(_session(fake, browser_options={"keep_alive": True, "allowed_domains": ["example.com"]}))
    assert fake.body("POST", "/cdp-url") == {"ttl_seconds": pbu.DEFAULT_TTL_SECONDS, "rotate": True} == {
        "ttl_seconds": 3600, "rotate": True}
    assert browser.keep_alive is True and browser.domains


@pytest.mark.parametrize("kw,want", [
    ({}, (70, "delete")),  # ceil(3600 / 60) + 10
    ({"ttl_seconds": 7200}, (130, "delete")),
    ({"ttl_seconds": 61, "on_exit": "pause"}, (12, "pause")),
    ({"ttl_seconds": 86400}, (1450, "delete")),
    ({"max_duration_minutes": 30, "on_expire": "pause"}, (30, "pause")),
    ({"on_exit": "pause", "on_expire": "delete"}, (70, "delete")),
])
def test_the_server_caps_the_lifetime(fake: FakeBrowsers, kw: dict[str, Any], want: tuple[int, str]) -> None:
    pb, _ = run(_session(fake, **kw))
    body = fake.body("POST", "/v1/browsers")
    assert (body["max_duration_minutes"], body["on_expire"]) == want == (pb.max_duration_minutes, pb.on_expire)


def test_browser_use_rejects_what_1_0_removed_before_any_browser_is_made(fake: FakeBrowsers) -> None:
    # 0.x options raise in browser-use 1.0; a Platinum browser made for them is cleaned up again
    with pytest.raises(TypeError, match="window_size"):
        run(_session(fake, browser_options={"window_size": {"width": 1280, "height": 800}}))
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_on_exit_pause_rotates_the_url_then_pauses_and_never_deletes(fake: FakeBrowsers) -> None:
    _, browser = run(_session(fake, on_exit="pause"))
    assert fake.paths() == ["POST /v1/browsers", "POST /v1/browsers/brw_1/cdp-url", f"CDP {MINTED_URL}",
                            "POST /v1/browsers/brw_1/cdp-url", "POST /v1/browsers/brw_1/pause"]
    assert fake.body("POST", "/cdp-url", 1) == {"ttl_seconds": 60, "rotate": True}
    assert fake.status == {"brw_1": "paused"}
    # connecting to a paused browser's URL wakes it: none handed out before the exit still works
    assert browser.cdp_url not in fake.live["brw_1"] and CREATE_URL not in fake.live["brw_1"]
    assert fake.live["brw_1"] == {"wss://3000-sbx_1.example.test/?t=rotated-2"}  # the exit's own, dropped unread


@pytest.mark.parametrize("kw", [{"idle_timeout_minutes": 1}, {"max_duration_minutes": 5}], ids=["idle", "lifetime-cap"])
def test_pause_of_a_browser_already_paused_during_the_block_warns_that_its_urls_live_on(
        fake: FakeBrowsers, caplog: pytest.LogCaptureFixture, kw: dict[str, Any]) -> None:
    # The idle timeout or max_duration_minutes paused it: the API refuses the rotation (409 browser_not_running).
    caplog.set_level(logging.WARNING, logger="platinum.browser_use")

    async def go() -> str:
        async with PlatinumBrowser(client=fake.client(), on_exit="pause", ttl_seconds=900, **kw) as browser:
            fake.status["brw_1"] = "paused"
            return str(browser.cdp_url)
    url = run(go())  # a clean exit: nothing raised
    assert fake.paths()[-2:] == ["POST /v1/browsers/brw_1/cdp-url", "GET /v1/browsers/brw_1"]
    assert not any(p.endswith("/pause") for p in fake.paths()) and fake.status == {"brw_1": "paused"}
    assert url in fake.live["brw_1"]  # not rotated: it still works, and says so
    warned = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("brw_1" in m and "already paused" in m and "stay valid until they expire" in m and "900 s" in m
               for m in warned)
    assert not any("?t=" in m for m in warned)


def test_a_refused_rotation_of_a_running_browser_still_pauses_and_is_raised(fake: FakeBrowsers) -> None:
    async def go() -> None:
        async with PlatinumBrowser(client=fake.client(), on_exit="pause"):
            fake.fail[("POST", "/cdp-url")] = httpx.Response(409, json={"code": "conflict", "error": "refused"})
    with pytest.raises(ConflictError, match="refused"):
        run(go())
    assert fake.paths()[-3:] == ["POST /v1/browsers/brw_1/cdp-url", "GET /v1/browsers/brw_1", "POST /v1/browsers/brw_1/pause"]
    assert fake.status == {"brw_1": "paused"}


def test_save_profile_saves_into_the_profile_before_the_delete(fake: FakeBrowsers) -> None:
    run(_session(fake, profile_id="bpf_1", save_profile=True))
    assert fake.paths() == ["POST /v1/browsers", "POST /v1/browsers/brw_1/cdp-url", f"CDP {MINTED_URL}",
                            "POST /v1/browsers/brw_1/save-profile", "DELETE /v1/browsers/brw_1"]
    assert fake.body("POST", "/save-profile") == {"profile_id": "bpf_1"}


def test_a_guarded_save_sends_its_guard(fake: FakeBrowsers) -> None:
    run(_session(fake, profile_id="bpf_1", save_profile=True, save_require_origins=("https://app.example.com",),
                 save_min_cookies=2))
    assert fake.body("POST", "/save-profile") == {"profile_id": "bpf_1", "require_origins": ["https://app.example.com"],
                                                  "min_cookies": 2}


def test_a_refused_guarded_save_keeps_the_profile_still_deletes_and_is_raised(fake: FakeBrowsers) -> None:
    fake.fail[("POST", "/save-profile")] = httpx.Response(409, json={
        "code": "profile_save_refused", "error": "save refused: the browser's cookie jar holds no cookie for https://app.example.com",
        "missing_origins": ["https://app.example.com"], "cookie_count": 0})
    with pytest.raises(ConflictError, match="save refused") as e:
        run(_session(fake, profile_id="bpf_1", save_profile=True, save_require_origins=["https://app.example.com"]))
    assert e.value.code == "profile_save_refused"
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_save_profile_then_pause(fake: FakeBrowsers) -> None:
    run(_session(fake, profile_id="bpf_1", save_profile=True, on_exit="pause"))
    assert fake.paths()[-3:] == ["POST /v1/browsers/brw_1/save-profile", "POST /v1/browsers/brw_1/cdp-url",
                                 "POST /v1/browsers/brw_1/pause"]


def test_no_save_without_save_profile(fake: FakeBrowsers) -> None:
    run(_session(fake, profile_id="bpf_1"))
    assert not any(p.endswith("/save-profile") for p in fake.paths())


# ── exit runs whatever happened ──

def test_exit_deletes_when_the_agent_raises_and_never_saves(fake: FakeBrowsers) -> None:
    # A restricted agent can still set cookies: a run that failed, maybe to a prompt injection, never writes the profile.
    async def go() -> None:
        async with PlatinumBrowser(client=fake.client(), profile_id="bpf_1", save_profile=True):
            raise RuntimeError("the agent failed")
    with pytest.raises(RuntimeError, match="the agent failed"):
        run(go())
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1"
    assert not any(p.endswith("/save-profile") for p in fake.paths())
    assert fake.status == {}


def test_exit_pauses_when_the_task_is_cancelled_and_never_saves(fake: FakeBrowsers) -> None:
    async def go() -> None:
        entered = asyncio.Event()

        async def body() -> None:
            async with PlatinumBrowser(client=fake.client(), on_exit="pause", profile_id="bpf_1", save_profile=True):
                entered.set()
                await asyncio.sleep(60)

        task = asyncio.ensure_future(body())
        await asyncio.wait_for(entered.wait(), 10)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)
    run(go())
    assert fake.paths()[-1] == "POST /v1/browsers/brw_1/pause" and fake.status == {"brw_1": "paused"}
    assert not any(p.endswith("/save-profile") for p in fake.paths())


async def _cancel_twice_during_the_delete(fake: FakeBrowsers, notes: list[str]) -> None:
    """Cancel the block, then cancel it again while its DELETE is in flight. The second cancel here comes from
    task.cancel() only. A real second Ctrl-C under asyncio.run cancels the shielded cleanup task too, and then the
    server's lifetime cap (max_duration_minutes) is what ends the browser."""
    entered, deleting, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    fake.hold_delete = (deleting, release)

    async def body() -> None:
        try:
            async with PlatinumBrowser(client=fake.client()):
                entered.set()
                await asyncio.sleep(60)
        except asyncio.CancelledError as e:
            notes.extend(getattr(e, "__notes__", []))
            raise

    task = asyncio.ensure_future(body())
    await asyncio.wait_for(entered.wait(), 10)
    task.cancel()
    try:
        await asyncio.wait_for(deleting.wait(), 10)
        task.cancel()  # the DELETE in flight still finishes
        await asyncio.sleep(0.05)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 10)


def test_a_second_cancel_during_the_cleanup_waits_for_it(fake: FakeBrowsers) -> None:
    notes: list[str] = []
    run(_cancel_twice_during_the_delete(fake, notes))
    assert fake.status == {} and notes == []


def test_a_second_cancel_still_reports_a_failed_delete(fake: FakeBrowsers, caplog: pytest.LogCaptureFixture) -> None:
    fake.fail[("DELETE", "/brw_1")] = httpx.Response(500, json={"code": "internal", "error": "boom"})
    caplog.set_level(logging.WARNING, logger="platinum.browser_use")
    notes: list[str] = []
    run(_cancel_twice_during_the_delete(fake, notes))
    assert fake.status == {"brw_1": "running"}  # the DELETE failed: it must be seen, not dropped by the cancel
    assert any("brw_1" in r.getMessage() and "boom" in r.getMessage() for r in caplog.records)
    assert any("brw_1" in n and "boom" in n for n in notes)


# ── a create that is cancelled or never answers ──

@pytest.mark.parametrize("on_exit", ["delete", "pause"])
def test_a_cancel_while_the_create_waits_deletes_what_it_made(fake: FakeBrowsers, on_exit: str) -> None:
    async def go() -> None:
        started, release = asyncio.Event(), asyncio.Event()
        fake.hold_create = (started, release)

        async def body() -> None:
            async with PlatinumBrowser(client=fake.client(), on_exit=on_exit):
                raise AssertionError("the block never runs")

        task = asyncio.ensure_future(body())
        await asyncio.wait_for(started.wait(), 10)
        task.cancel()  # Ctrl-C while the server is still making the browser
        await asyncio.sleep(0.05)
        assert not task.done()  # the cleanup waits for the create
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)
    run(go())
    assert fake.paths() == ["POST /v1/browsers", "DELETE /v1/browsers/brw_1"]  # deleted, whatever on_exit says
    assert fake.status == {}


def test_a_create_whose_answer_timed_out_is_found_by_its_tag_and_deleted(fake: FakeBrowsers) -> None:
    fake.create_times_out = True
    fake.status["brw_0"], fake.meta["brw_0"] = "running", {"platinum_browser_use": "another-run"}
    pb = PlatinumBrowser(client=fake.client())

    async def go() -> None:
        async with pb:
            raise AssertionError("the block never runs")
    with pytest.raises(PlatinumTimeoutError):
        run(go())
    assert fake.paths() == ["POST /v1/browsers", "GET /v1/browsers", "DELETE /v1/browsers/brw_1"]
    create, listed = fake.requests[0], fake.requests[1]
    assert create.headers["idempotency-key"] == f"platinum-browser-use-{pb.tag}"
    assert json.loads(create.content)["metadata"] == {"platinum_browser_use": pb.tag}
    assert listed.url.params["metadata[platinum_browser_use]"] == pb.tag
    assert fake.status == {"brw_0": "running"}  # only this run's browser


@pytest.mark.parametrize("status,looked", [(400, False), (403, False), (503, True)])
def test_a_create_that_answered_an_error_looks_for_a_browser_only_after_a_5xx(
        fake: FakeBrowsers, status: int, looked: bool) -> None:
    fake.fail[("POST", "/v1/browsers")] = httpx.Response(status, json={"code": "x", "error": "refused"})
    with pytest.raises(PlatinumError, match="refused"):
        run(_session(fake))
    assert fake.paths() == ["POST /v1/browsers"] + (["GET /v1/browsers"] if looked else [])


def test_a_failed_enter_deletes_even_with_on_exit_pause_and_never_saves(fake: FakeBrowsers) -> None:
    fake.fail[("POST", "/cdp-url")] = httpx.Response(503, json={"code": "browser_not_ready", "error": "not ready"})
    with pytest.raises(ServerError):
        run(_session(fake, on_exit="pause", profile_id="bpf_1", save_profile=True))
    assert fake.paths() == ["POST /v1/browsers", "POST /v1/browsers/brw_1/cdp-url", "DELETE /v1/browsers/brw_1"]
    assert fake.status == {}


def test_a_broken_stderr_does_not_leak_the_browser(fake: FakeBrowsers, monkeypatch: pytest.MonkeyPatch) -> None:
    class Broken:
        def write(self, s: str) -> int:
            raise BrokenPipeError(32, "Broken pipe")

        def flush(self) -> None:
            raise BrokenPipeError(32, "Broken pipe")
    monkeypatch.setattr(sys, "stderr", Broken())
    run(_session(fake))  # the block ran
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_exit_twice_is_a_no_op(fake: FakeBrowsers) -> None:
    async def go() -> int:
        pb = PlatinumBrowser(client=fake.client(), profile_id="bpf_1", save_profile=True)
        async with pb:
            pass
        n = len(fake.calls)
        await pb.__aexit__(None, None, None)  # neither re-saves a deleted browser nor raises NotFoundError
        return n
    n = run(go())
    assert len(fake.calls) == n and fake.paths()[-1] == "DELETE /v1/browsers/brw_1"


def test_a_failure_after_the_create_still_deletes(fake: FakeBrowsers) -> None:
    fake.fail[("POST", "/cdp-url")] = httpx.Response(503, json={"code": "browser_not_ready", "error": "not ready"})
    with pytest.raises(ServerError):
        run(_session(fake))
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_a_url_that_never_answers_deletes_the_browser_and_says_so_without_the_url(
        fake: FakeBrowsers, monkeypatch: pytest.MonkeyPatch) -> None:
    async def never(url: str, timeout: float = 0) -> float:
        return await REAL_WAIT_FOR_CDP("ws://127.0.0.1:9/?t=" + TOKEN, timeout=0.3)  # a port nothing listens on
    monkeypatch.setattr(pbu, "wait_for_cdp", never)
    with pytest.raises(PlatinumError, match="did not answer within") as e:
        run(_session(fake))
    assert TOKEN not in str(e.value)
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_a_failed_save_still_deletes_and_is_raised(fake: FakeBrowsers) -> None:
    fake.fail[("POST", "/save-profile")] = httpx.Response(502, json={"code": "browser_profile_save_failed", "error": "x"})
    with pytest.raises(ServerError, match="x"):
        run(_session(fake, profile_id="bpf_1", save_profile=True))
    assert fake.paths()[-1] == "DELETE /v1/browsers/brw_1" and fake.status == {}


def test_a_cleanup_failure_never_hides_the_agents_error(fake: FakeBrowsers) -> None:
    fake.fail[("DELETE", "/brw_1")] = httpx.Response(500, json={"code": "internal", "error": "boom"})

    async def go() -> None:
        async with PlatinumBrowser(client=fake.client()):
            raise RuntimeError("the agent failed")
    with pytest.raises(RuntimeError, match="the agent failed") as e:
        run(go())
    assert any("brw_1" in n and "boom" in n for n in getattr(e.value, "__notes__", []))


def test_an_already_deleted_browser_is_not_an_error(fake: FakeBrowsers) -> None:
    async def go() -> None:
        async with PlatinumBrowser(client=fake.client()):
            del fake.status["brw_1"]
    run(go())


# ── restricted CDP by default for a signed-in profile ──

@pytest.mark.parametrize("kw,want", [
    ({"profile_id": "bpf_1"}, "restricted"),
    ({"profile_id": "bpf_1", "cdp_access": "full"}, "full"),
    ({}, None),  # not sent: the API's default, full
    ({"cdp_access": "restricted"}, "restricted"),
    ({"cdp_access": "full"}, "full"),
])
def test_restricted_is_the_default_when_profile_id_is_set(fake: FakeBrowsers, kw: dict[str, Any], want: Optional[str]) -> None:
    pb, _ = run(_session(fake, **kw))
    assert fake.body("POST", "/v1/browsers").get("cdp_access") == want
    assert pb.cdp_access == want


# ── the CDP URL is a credential ──

def test_the_cdp_url_is_never_printed_or_logged(fake: FakeBrowsers, capfd: pytest.CaptureFixture[str],
                                                caplog: pytest.LogCaptureFixture) -> None:
    fake.fail[("DELETE", "/brw_1")] = httpx.Response(500, json={"code": "internal", "error": "boom"})
    caplog.set_level(logging.DEBUG)

    async def go() -> PlatinumBrowser:
        pb = PlatinumBrowser(client=fake.client(), profile_id="bpf_1", save_profile=True)
        async with pb as browser:
            assert browser.cdp_url == MINTED_URL
            print(repr(pb), file=sys.stderr)
            raise RuntimeError("the agent failed")
    with pytest.raises(RuntimeError) as e:
        run(go())
    out, err = capfd.readouterr()
    seen = out + err + caplog.text + "\n".join(getattr(e.value, "__notes__", []))
    assert TOKEN not in seen and "?t=" not in seen
    assert "Platinum browser brw_1: https://dev.example.test/dashboard#browsers" in err


# ── waiting for the CDP URL, on a real WebSocket ──

class _CdpServer:
    """A WebSocket server that answers Browser.getVersion after an event, refusing the first `refuse` upgrades."""

    def __init__(self, refuse: int = 0) -> None:
        self.refuse, self.upgrades, self.server = refuse, 0, None

    def refuse_some(self, connection: Any, request: Any) -> Any:
        self.upgrades += 1
        if self.upgrades <= self.refuse:
            return connection.respond(HTTPStatus.SERVICE_UNAVAILABLE, "browser_not_ready\n")
        return None

    async def handler(self, ws: Any) -> None:
        msg = json.loads(await ws.recv())
        await ws.send(json.dumps({"method": "Target.targetCreated", "params": {}}))
        await ws.send(json.dumps({"id": msg["id"], "result": {"product": "Chrome/159"}}))
        await ws.wait_closed()

    async def __aenter__(self) -> str:
        self.server = await serve(self.handler, "127.0.0.1", 0, process_request=self.refuse_some)
        port = self.server.sockets[0].getsockname()[1]
        return f"ws://127.0.0.1:{port}/?t={TOKEN}"

    async def __aexit__(self, *exc: Any) -> None:
        self.server.close()
        await self.server.wait_closed()


def test_wait_for_cdp_returns_once_the_url_answers() -> None:
    async def go() -> tuple[float, int]:
        cdp = _CdpServer()
        async with cdp as url:
            took = await REAL_WAIT_FOR_CDP(url, timeout=10)
        return took, cdp.upgrades
    took, upgrades = run(go())
    assert upgrades == 1 and 0 <= took < 5


def test_wait_for_cdp_tries_again_until_the_browser_is_ready() -> None:
    async def go() -> int:
        cdp = _CdpServer(refuse=2)
        async with cdp as url:
            await REAL_WAIT_FOR_CDP(url, timeout=15)
        return cdp.upgrades
    assert run(go()) == 3  # two 503s, then the answer


def test_wait_for_cdp_gives_up_without_naming_the_token() -> None:
    with pytest.raises(PlatinumError, match="did not answer within 0.5 s") as e:
        run(REAL_WAIT_FOR_CDP(f"ws://127.0.0.1:9/?t={TOKEN}", timeout=0.5))
    assert TOKEN not in str(e.value)
    # websockets names the whole URL when it refuses one: the error keeps the reason, not the token
    with pytest.raises(PlatinumError, match="scheme isn't ws or wss") as e:
        run(REAL_WAIT_FOR_CDP(f"https://127.0.0.1:9/?t={TOKEN}", timeout=0.3))
    assert TOKEN not in str(e.value) and "?t=<redacted>" in str(e.value)


def test_dashboard_url_pairs_the_api_host_with_the_web_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PLATINUM_WEB_URL", raising=False)
    assert dashboard_url("https://api.platinum.dev") == "https://platinum.dev/dashboard#browsers"
    assert dashboard_url("https://api-dev.platinum.dev/") == "https://dev.platinum.dev/dashboard#browsers"
    assert dashboard_url("https://us-east.api.platinum.dev") == "https://platinum.dev/dashboard#browsers"
    assert dashboard_url("http://localhost:3000") == "http://localhost:3000/dashboard#browsers"
    monkeypatch.setenv("PLATINUM_WEB_URL", "https://console.example.com/")
    assert dashboard_url("https://api.platinum.dev") == "https://console.example.com/dashboard#browsers"


# ── options are checked before anything is made ──

@pytest.mark.parametrize("kw,err", [
    ({"on_exit": "stop"}, "on_exit"),
    ({"on_expire": "stop"}, "on_expire"),
    ({"max_duration_minutes": 0}, "max_duration_minutes"),
    ({"max_duration_minutes": 10081}, "max_duration_minutes"),
    ({"max_duration_minutes": True}, "max_duration_minutes"),
    ({"cdp_access": "read-only"}, "cdp_access"),
    ({"save_profile": True}, "profile_id"),
    ({"profile_id": "bpf_1", "save_require_origins": ["https://app.example.com"]}, "save_profile=True"),
    ({"profile_id": "bpf_1", "save_min_cookies": 2}, "save_profile=True"),
    ({"ttl_seconds": 30}, "ttl_seconds"),
    ({"ttl_seconds": 86401}, "ttl_seconds"),
    ({"browser_options": {"cdp_url": "wss://x"}}, "cdp_url"),
])
def test_bad_options_raise_before_any_request(fake: FakeBrowsers, kw: dict[str, Any], err: str) -> None:
    with pytest.raises(ValueError, match=err):
        PlatinumBrowser(client=fake.client(), **kw)
    assert fake.calls == []


def test_importing_platinum_does_not_import_browser_use() -> None:
    code = "import sys, platinum, platinum.aio; sys.exit(1 if any(m == 'browser_use' or m.startswith('browser_use.') for m in sys.modules) else 0)"
    assert subprocess.run([sys.executable, "-c", code], check=False).returncode == 0
