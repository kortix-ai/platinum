"""Regional routing against two real HTTP servers on loopback: a default host
(the api.platinum.dev role) and a regional host (us-east.api.platinum.dev).
Real sockets, one shared store, like the two control planes that share an
organization. The default host serves eu-west itself and FORWARDS every us-east
call to the regional host, counting each forward: the hop the SDK exists to
skip. No mock transport: what crosses the wire is what is asserted. Twin of
sdk-ts test/regional-routing-two-hosts.test.ts, run on the sync AND the async
client.
"""
import asyncio
import inspect
import json
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

import httpx
import pytest

from platinum import Platinum, PlatinumError
from platinum import _regional
from platinum.aio import AsyncPlatinum

KINDS = pytest.mark.parametrize("kind", ["sync", "async"])


class World:
    """The organization both control planes serve, and what each one saw."""

    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.rows: Dict[str, Dict[str, Any]] = {}
        self.hits: Dict[str, List[str]] = {"eu-west": [], "us-east": []}
        self.forwards = 0
        self.regional_status = 0    # when set, the regional EDGE answers every client request with it (no Platinum code)
        self.cp_status = 0          # when set, the regional CONTROL PLANE answers every request with it (a Platinum code)
        self.seq = 0
        self.home = ""
        self.regional = ""          # where the regional control plane listens (the default host forwards here)
        self.public_regional = ""   # the regional host the API advertises to clients (api_url)
        self.lock = threading.Lock()


W = World()


def _view(r: Dict[str, Any]) -> Dict[str, Any]:
    if r["kind"] == "browser":
        return {"id": r["id"], "status": "deleted" if r["deleted"] else "running", "region": r["region"],
                "sandbox_id": f"sbx_of_{r['id']}"}
    return {"id": r["id"], "state": "deleted" if r["deleted"] else "running", "region": r["region"],
            "api_url": W.public_regional if r["region"] == "us-east" else W.home, "host_id": "h1"}


def _control_plane(mine: str) -> type:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_a: Any) -> None:
            pass

        def _send(self, status: int, body: Any) -> None:
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _send_html(self, status: int) -> None:
            raw = f"<html>{status} Bad Gateway</html>".encode()
            self.send_response(status)
            self.send_header("content-type", "text/html")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _body(self) -> Optional[Dict[str, Any]]:
            n = int(self.headers.get("content-length") or 0)
            return json.loads(self.rfile.read(n)) if n else None

        def _forward(self, body: Optional[Dict[str, Any]]) -> None:
            with httpx.Client() as h:
                res = h.request(self.command, W.regional + self.path,
                                headers={"authorization": self.headers["authorization"], "x-pt-proxied": "1"},
                                json=body)
            self._send(res.status_code, res.json())

        def _handle(self) -> None:
            if self.headers.get("authorization") != "Bearer tok":
                return self._send(401, {"code": "unauthorized"})
            path = self.path.split("?", 1)[0]
            with W.lock:
                W.hits[mine].append(f"{self.command} {path}")
            # A failing regional edge: requests from clients fail, the control planes' own hop does not.
            if mine == "us-east" and W.regional_status and self.headers.get("x-pt-proxied") != "1":
                return self._send_html(W.regional_status)
            # The regional control plane itself refusing: every caller, forwarded or not, gets the same answer.
            if mine == "us-east" and W.cp_status:
                return self._send(W.cp_status, {"code": "no_capacity", "error": "no placeable host"})
            if path == "/v1/regions":
                return self._send(200, [{"region": "eu-west", "label": "EU West", "api_url": W.home},
                                        {"region": "us-east", "label": "US East", "api_url": W.public_regional}])
            parts = path.strip("/").split("/")
            if len(parts) < 2 or parts[0] != "v1" or parts[1] not in ("sandboxes", "browsers"):
                return self._send(404, {"code": "not_found"})
            kind = "sandbox" if parts[1] == "sandboxes" else "browser"
            rid = parts[2] if len(parts) > 2 else None
            rest = "/" + "/".join(parts[3:]) if len(parts) > 3 else ""
            if rid is None:
                if self.command == "GET":
                    rows = [_view(r) for r in W.rows.values() if r["kind"] == kind and not r["deleted"]]
                    return self._send(200, {"rows": rows, "total": len(rows), "has_more": False})
                body = self._body() or {}
                region = body.get("region") or mine
                if region != mine:
                    with W.lock:
                        W.forwards += 1
                    return self._forward(body)
                with W.lock:
                    W.seq += 1
                    new_id = f"{'sbx' if kind == 'sandbox' else 'brw'}_{'US' if mine == 'us-east' else 'EU'}{W.seq}"
                    W.rows[new_id] = {"id": new_id, "region": region, "kind": kind, "deleted": False}
                return self._send(201, _view(W.rows[new_id]))
            row = W.rows.get(rid)
            missing = {"code": "sandbox_not_found" if kind == "sandbox" else "not_found"}
            # The regional control plane's database holds only its own region's rows.
            if row is None or (row["region"] != mine and mine == "us-east"):
                return self._send(404, missing)
            if row["region"] != mine:
                with W.lock:
                    W.forwards += 1
                return self._forward(self._body() if self.command not in ("GET", "DELETE") else None)
            if self.command == "DELETE":
                row["deleted"] = True
                return self._send(200, {"id": row["id"], "status": "deleted"})
            if rest == "/exec":
                self._body()
                return self._send(200, {"result": {"stdout": f"ran in {mine}", "exit_code": 0}})
            if rest == "/cdp-url":
                self._body()
                return self._send(200, {"id": row["id"], "cdp_url": f"ws://{mine}.invalid/cdp", "expires_at": "2026-12-07T00:00:00Z"})
            return self._send(200, _view(row))

        do_GET = do_POST = do_DELETE = do_PATCH = do_PUT = _handle

    return Handler


def _serve(mine: str) -> ThreadingHTTPServer:
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _control_plane(mine))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def _closed_port() -> str:
    """A loopback port nothing listens on: connecting is refused at once."""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return f"http://localhost:{port}"


@pytest.fixture(scope="module")
def servers():
    home, regional = _serve("eu-west"), _serve("us-east")
    yield home, regional
    home.shutdown()
    regional.shutdown()


@pytest.fixture(autouse=True)
def world(servers, monkeypatch):
    home, regional = servers
    W.reset()
    # Loopback names on both sides: _pinnable_origin accepts loopback <-> loopback over http.
    W.home = f"http://127.0.0.1:{home.server_address[1]}"
    W.regional = f"http://localhost:{regional.server_address[1]}"
    W.public_regional = W.regional
    _regional._reset_for_tests()
    for k in ("PLATINUM_REGIONAL_ROUTING", "PLATINUM_API_URL", "PT_API_URL"):
        monkeypatch.delenv(k, raising=False)
    yield W
    _regional._reset_for_tests()


def client(kind: str, **kw: Any) -> Any:
    opts: Dict[str, Any] = {"token": "tok", "api_url": W.home, "regional_routing": True, "retries": 0}
    opts.update(kw)
    return (Platinum if kind == "sync" else AsyncPlatinum)(**opts)


async def aw(x: Any) -> Any:
    return await x if inspect.isawaitable(x) else x


@KINDS
def test_without_routing_every_us_east_call_takes_the_forwarding_hop(kind):
    async def go():
        c = client(kind, regional_routing=False)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        await aw(c.sandboxes.get(sbx.id))
        await aw(c.sandboxes.delete(sbx.id))
        b = await aw(c.browsers.create(region="us-east"))
        await aw(c.browsers.cdp_url(b["id"]))
        await aw(c.browsers.delete(b["id"]))
        assert W.forwards == 6
    asyncio.run(go())


@KINDS
def test_with_routing_a_us_east_sandbox_and_browser_never_take_the_hop(kind):
    async def go():
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        assert sbx._c.api_url == W.regional
        assert (await aw(sbx.exec("true"))).stdout == "ran in us-east"
        await aw(client(kind).sandboxes.get(sbx.id))      # a fresh client, as an adapter makes per call
        await aw(client(kind).sandboxes.delete(sbx.id))
        b = await aw(c.browsers.create(region="us-east"))
        assert (await aw(c.browsers.cdp_url(b["id"])))["cdp_url"] == "ws://us-east.invalid/cdp"
        await aw(c.browsers.delete(b["id"]))
        assert W.forwards == 0
        # The default host was asked once, for the region map; nothing about us-east resources.
        assert W.hits["eu-west"] == ["GET /v1/regions"]
    asyncio.run(go())


@KINDS
def test_eu_west_resources_and_region_less_creates_stay_on_the_default_host(kind):
    async def go():
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t"))
        await aw(c.sandboxes.delete(sbx.id))
        b = await aw(c.browsers.create(region="eu-west"))
        await aw(c.browsers.delete(b["id"]))
        assert W.hits["us-east"] == []
        assert [h for h in W.hits["eu-west"] if h != "GET /v1/regions"] == [
            "POST /v1/sandboxes", f"DELETE /v1/sandboxes/{sbx.id}", "POST /v1/browsers", f"DELETE /v1/browsers/{b['id']}",
        ]
    asyncio.run(go())


@KINDS
def test_a_regional_host_that_cannot_be_reached_the_calls_go_through_the_default_host_and_succeed(kind):
    async def go():
        W.public_regional = _closed_port()     # its DNS or edge is down; the control planes still talk
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        assert (await aw(c.sandboxes.get(sbx.id)))["state"] == "running"
        await aw(c.sandboxes.delete(sbx.id))
        # Refused before anything was sent, so even the create could go to the default host,
        # and the down host is skipped after that: no second refused connect.
        assert W.hits["eu-west"] == ["GET /v1/regions", "POST /v1/sandboxes",
                                     f"GET /v1/sandboxes/{sbx.id}", f"DELETE /v1/sandboxes/{sbx.id}"]
        assert W.forwards == 3
    asyncio.run(go())


@KINDS
def test_a_regional_5xx_on_a_read_the_default_host_serves_it_once(kind):
    async def go():
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        W.regional_status = 502
        assert (await aw(c.sandboxes.get(sbx.id)))["state"] == "running"
        assert W.hits["eu-west"][-1] == f"GET /v1/sandboxes/{sbx.id}"
        # A 5xx is not "down": the next call tries the regional host again.
        W.regional_status = 0
        await aw(c.sandboxes.get(sbx.id))
        assert W.hits["us-east"][-1] == f"GET /v1/sandboxes/{sbx.id}"
        assert len([h for h in W.hits["eu-west"] if h.startswith("GET /v1/sandboxes/")]) == 1
    asyncio.run(go())


@KINDS
def test_the_regional_control_planes_own_503_stands_the_default_host_would_only_forward_it_back(kind):
    async def go():
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        W.cp_status = 503
        before = len(W.hits["eu-west"])
        with pytest.raises(PlatinumError) as e:
            await aw(c.sandboxes.get(sbx.id))
        assert (e.value.status, e.value.code) == (503, "no_capacity")
        assert len(W.hits["eu-west"]) == before
    asyncio.run(go())


@KINDS
def test_a_regional_5xx_on_exec_is_not_resent_the_command_may_have_run(kind):
    async def go():
        c = client(kind)
        sbx = await aw(c.sandboxes.create(template="t", region="us-east"))
        W.regional_status = 500
        with pytest.raises(PlatinumError) as e:
            await aw(sbx.exec("true"))
        assert e.value.status == 500
        assert [h for h in W.hits["eu-west"] if h.endswith("/exec")] == []
    asyncio.run(go())


@KINDS
def test_a_resource_the_regional_host_does_not_have_is_found_through_the_default_host(kind):
    async def go():
        c = client(kind)
        await aw(c.regions.list())                       # the region map: us-east -> the regional host
        eu = await aw(c.sandboxes.create(template="t"))
        # Teach the SDK a wrong home for it, as a stale list row would.
        c._routes.learn("GET", "/v1/sandboxes", {"rows": [{"id": eu.id, "region": "us-east", "api_url": W.regional}]})
        got = await aw(c.sandboxes.get(eu.id))
        assert got["id"] == eu.id
        assert W.hits["us-east"] == [f"GET /v1/sandboxes/{eu.id}"]
        assert W.hits["eu-west"][-1] == f"GET /v1/sandboxes/{eu.id}"
    asyncio.run(go())
