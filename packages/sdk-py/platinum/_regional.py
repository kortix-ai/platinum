"""Regional routing: a call about a sandbox or a browser goes straight to the
API host of the region it lives in. Twin of sdk-ts ``src/regional.ts``; the
sync and async clients share it.

WHY
api.platinum.dev is served from eu-west. A call it receives about a us-east
sandbox or browser is forwarded to the us-east control plane. For a caller in
the US that hop cost +180 ms per create, +390 ms per delete and ~70 ms per other
call (Prod, 2026-12). https://us-east.api.platinum.dev reaches that control
plane directly. Sandbox handles already pinned themselves to the row's
``api_url`` (``_for_origin``), but a call by bare id (``sandboxes.get(id)``,
``sandboxes.delete(id)``, every ``browsers.*`` call) and every create did not.

WHERE A CALL GOES
- /v1/sandboxes/<id>… and /v1/browsers/<id>… for a resource this process has
  seen in an answer (a create, get, list…, through any client with the same
  default host, so a client made per call still finds it): that resource's
  host. That is the row's ``api_url`` when it has one, else the host of its
  ``region``.
- POST /v1/sandboxes and POST /v1/browsers that name a region with a host of its
  own: that host. A create that names no region stays on the default host: a
  regional control plane places such a create in its own region, or refuses it.
- everything else (lists, templates, regions, billing, keys, profiles,
  webhooks): the default host.
The host of a region comes from the API: ``api_url`` on each GET /v1/regions
row. KNOWN_REGIONAL_HOSTS seeds the map for the hosted API so that the first
create needs no extra round trip; GET /v1/regions replaces the seed. A create
naming a region the map does not know reads GET /v1/regions first (at most once
per REGIONS_TTL_S). Where a resource lives comes only from the rows the API
itself builds: a create's answer, a list's rows, and GET/PATCH of the resource.
Answers about things inside a sandbox (files, processes, exec) can carry what
the guest wrote, so they teach nothing.

SAFETY
- On only for the hosted API (DEFAULT_API_URL). A client given any other
  api_url keeps every call on it unless it sets ``regional_routing=True``.
  ``regional_routing=False`` or PLATINUM_REGIONAL_ROUTING=0 turns it off;
  handles then pin to ``api_url`` exactly as before.
- A call is only ever routed to a host in the region map, and a host enters the
  map only from the seed or GET /v1/regions, only if ``_pinnable_origin``
  accepts it AND it is the default host or a name under it
  (us-east.api.platinum.dev under api.platinum.dev; never a preview host). A
  row's api_url only chooses among those hosts.
- A call that fails on a regional host is sent to the default host once, within
  the call's own deadline, and never by ``_request_once``:
  any transport failure marks the host down for DOWN_S (later calls go to the
  default host); the call itself is resent only if it never reached the server
  (DNS, refused) or is idempotent;
  a 5xx without a Platinum error code (an edge in front of the regional host,
  not its control plane): idempotent calls, unless the answer said not to
  retry. A control plane's own 5xx would be forwarded back to it, so it stands;
  the resource is not on that host (404 sandbox_not_found or browser_not_found,
  or a bare not_found on /v1/<kind>/<id>), on a host the SDK chose from its own
  map: the remembered host is forgotten and the call resent. A handle's host
  was named by the server: its 404 stands. A create's 404 stands: a create may
  have done work first.
  A client-side timeout is not sent again elsewhere: its time is spent.
"""

from __future__ import annotations

import asyncio
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Awaitable, Callable, Dict, Mapping, Optional, Tuple

import httpx

from ._retry import failed_to_connect, told_to_retry

#: Regions of the hosted API and the API host that serves each one. A seed:
#: ``api_url`` from GET /v1/regions replaces it. eu-west is served by the
#: default host itself.
KNOWN_REGIONAL_HOSTS: Mapping[str, str] = MappingProxyType({
    "us-east": "https://us-east.api.platinum.dev",
    "eu-west": "https://api.platinum.dev",
})

#: Seconds a regional host that could not be reached is skipped.
DOWN_S = 5 * 60.0
#: Seconds between GET /v1/regions reads a create naming an unknown region may cause.
REGIONS_TTL_S = 10 * 60.0
#: Seconds a read of GET /v1/regions may hold up a create that waits for it.
REGIONS_READ_S = 5.0
#: Resources remembered per default host, oldest dropped first.
MAX_REMEMBERED = 10_000


class _Clock:
    """Replaceable in tests. Not public API."""
    now = staticmethod(time.monotonic)


clock = _Clock()

_IDEMPOTENT = frozenset({"GET", "HEAD", "OPTIONS", "DELETE"})
# /v1/sandboxes or /v1/browsers, then an optional id segment and the rest.
# Always fullmatch(): re's `$` also matches before a trailing newline.
_RESOURCE_PATH = re.compile(r"^/v1/(sandboxes|browsers)(?:/([A-Za-z0-9_-]+))?(/[^?]*)?(?:\?.*)?$")
# Only these are routed by id: everything else under those collections
# (profiles, credentials, extensions, signing-keys, events, from-snapshot…) is
# global or region-agnostic and never matches.
_ROUTED_ID = re.compile(r"^(sbx|brw)_[A-Za-z0-9]+$")
# 404 codes that say the sandbox or browser itself is not on this control
# plane, wherever in its paths they come from. A bare ``not_found`` (or none)
# says so only on /v1/<kind>/<id> itself: under it, ``not_found`` also means a
# profile or a recording, and path_not_found, process_not_found… are answers
# about something inside a resource the host does serve.
_RESOURCE_MISSING = frozenset({"sandbox_not_found", "browser_not_found"})


@dataclass(frozen=True)
class RegionalVerdict:
    """What a failure on a regional host means: resend the call to the default
    host (once), mark the host down, forget where the resource lives."""
    resend: bool
    down: bool
    forget: bool


def regional_fallback(err: BaseException, method: str, *, pinned: bool, bare: bool,
                      routed: bool) -> Optional[RegionalVerdict]:
    """What a call that failed on a regional host does next, or None when the
    failure stands. ``pinned``: the host was named by the server for this
    handle (``_for_origin``), not chosen by the SDK from its map. ``bare``: the
    path is /v1/<kind>/<id> itself. ``routed``: the path names a sandbox or
    browser id (``routed_id``), so a create's 404 is never resent. A
    client-side timeout gives no verdict at all: nothing is resent and the host
    is not marked down."""
    from . import PlatinumConnectionError, PlatinumError, PlatinumTimeoutError
    if not isinstance(err, PlatinumError) or isinstance(err, PlatinumTimeoutError):
        return None
    idempotent = method.upper() in _IDEMPOTENT
    if isinstance(err, PlatinumConnectionError):
        return RegionalVerdict(resend=failed_to_connect(err) or idempotent, down=True, forget=False)
    if err.status == 404 and routed and not pinned and (
            err.code in _RESOURCE_MISSING or (bare and (not err.code or err.code == "not_found"))):
        return RegionalVerdict(resend=True, down=False, forget=True)
    if err.status == 409 and err.code == "cross_region_in_process":
        return RegionalVerdict(resend=True, down=False, forget=True)
    if err.status >= 500 and idempotent and not err.code and told_to_retry(err) is not False:
        return RegionalVerdict(resend=True, down=False, forget=False)
    return None


def regional_host(home: str, origin: Any) -> Optional[str]:
    """Whether ``origin`` may be a regional host for a client of ``home``: one
    ``_pinnable_origin`` accepts that is ``home`` itself or a name under it,
    with no explicit port (or, for a loopback ``home``, any loopback origin,
    port included). The normalized origin, or None."""
    from . import _is_loopback, _pinnable_origin
    o = _pinnable_origin(home, origin)
    if not o:
        return None
    try:
        hu, tu = httpx.URL(home), httpx.URL(o)
        h, t = hu.host.lower(), tu.host.lower()
    except Exception:
        return None
    if not h or not t:
        return None
    if _is_loopback(t) and _is_loopback(h):
        return o
    if tu.port is not None:
        return None
    return o if t == h or t.endswith("." + h) else None


def create_region(method: str, path: str, body: Any) -> Optional[str]:
    """The region a create names: POST /v1/sandboxes or /v1/browsers with a
    string ``region`` in the body. None for any other call."""
    if method.upper() != "POST":
        return None
    m = _RESOURCE_PATH.fullmatch(path)
    if not m or m.group(2) is not None or m.group(3) is not None:
        return None
    region = body.get("region") if isinstance(body, dict) else None
    return region if isinstance(region, str) and region else None


def routed_id(path: str) -> Optional[str]:
    """The sandbox or browser id a call is about, when it is one routed by id."""
    m = _RESOURCE_PATH.fullmatch(path)
    rid = m.group(2) if m else None
    return rid if rid is not None and _ROUTED_ID.fullmatch(rid) else None


def is_bare_resource(path: str) -> bool:
    """Whether the path is /v1/<kind>/<id> itself, nothing under it."""
    m = _RESOURCE_PATH.fullmatch(path)
    return bool(m) and m.group(2) is not None and m.group(3) is None  # type: ignore[union-attr]


class RegionalRoutes:
    """Where calls go, for every client of one default host in this process:
    region -> host, resource id -> host, and the hosts that could not be reached."""

    def __init__(self, home: str, seed: Optional[Mapping[str, str]] = None):
        self.home = home
        self._regions: Dict[str, str] = {}
        self._ids: "OrderedDict[str, str]" = OrderedDict()
        self._down: Dict[str, float] = {}
        self._regions_read_at = float("-inf")
        # A sync read in flight: the event it sets when done, and the wall-clock
        # (time.monotonic) moment after which nobody waits for it.
        self._reading: Optional[Tuple[threading.Event, float]] = None
        # An async read in flight: its loop, its task, and that loop's time
        # after which nobody waits for it.
        self._areading: Optional[Tuple[asyncio.AbstractEventLoop, "asyncio.Task[None]", float]] = None
        # Guards the maps against client threads; never held across a request.
        self._lock = threading.Lock()
        for region, host in (seed or {}).items():
            self._set_region(region, host)

    def host_for(self, method: str, path: str, body: Any) -> str:
        """The host a call goes to: a regional host, or ``home``."""
        region = create_region(method, path, body)
        if region is not None:
            return self._usable(self._regions.get(region))
        rid = routed_id(path)
        return self._usable(self._ids.get(rid)) if rid else self.home

    def needs_regions(self, region: str) -> bool:
        """Whether a create naming ``region`` should read GET /v1/regions first
        (or wait for the read already under way)."""
        if region in self._regions:
            return False
        return (self._reading is not None or self._areading is not None
                or clock.now() - self._regions_read_at >= REGIONS_TTL_S)

    def read_regions(self, read: Callable[[], Any]) -> None:
        """Reads the region map once, however many threads ask at the same
        time. The thread that reads is bounded by the request's own timeout;
        the others wait for it at most REGIONS_READ_S. A failed or late read
        counts as a read: the map keeps what it had."""
        with self._lock:
            reading = self._reading
            if reading is None:
                if clock.now() - self._regions_read_at < REGIONS_TTL_S:
                    return
                self._regions_read_at = clock.now()
                mine = self._reading = (threading.Event(), time.monotonic() + REGIONS_READ_S)
            else:
                mine = None
        if mine is None:
            assert reading is not None
            reading[0].wait(max(0.0, reading[1] - time.monotonic()))
            return
        try:
            read()
        except Exception:
            pass
        finally:
            with self._lock:
                if self._reading is mine:
                    self._reading = None
            mine[0].set()

    async def aread_regions(self, read: Callable[[], Awaitable[Any]]) -> None:
        """Async twin of :meth:`read_regions`: callers on one event loop share
        one read, and none waits for it longer than REGIONS_READ_S."""
        loop = asyncio.get_running_loop()
        with self._lock:
            cur = self._areading
            if cur is not None and cur[0] is loop:
                task, until = cur[1], cur[2]
            elif cur is not None or self._reading is not None:
                # A read on another loop or thread is under way: do not block
                # this loop on it; the call goes where the map says now.
                return
            elif clock.now() - self._regions_read_at < REGIONS_TTL_S:
                return
            else:
                self._regions_read_at = clock.now()
                task = loop.create_task(self._aread_once(read))
                until = loop.time() + REGIONS_READ_S
                self._areading = (loop, task, until)
        try:
            await asyncio.wait_for(asyncio.shield(task), max(0.0, until - loop.time()))
        except (asyncio.TimeoutError, Exception):
            pass

    async def _aread_once(self, read: Callable[[], Awaitable[Any]]) -> None:
        try:
            await read()
        except Exception:
            pass
        finally:
            with self._lock:
                cur = self._areading
                if cur is not None and cur[1] is asyncio.current_task():
                    self._areading = None

    def learn(self, method: str, path: str, answer: Any) -> None:
        """Learns from an answer the API builds itself: GET /v1/regions (the
        region map), a create's answer, a list's rows, and GET/PATCH of one
        sandbox or browser (whose row must be that resource). Nothing else teaches."""
        m = method.upper()
        p = path.split("?", 1)[0]
        if p == "/v1/regions":
            if m != "GET" or not isinstance(answer, list):
                return
            self._regions_read_at = clock.now()   # any answer is a fresh read
            for row in answer:
                if isinstance(row, dict) and isinstance(row.get("region"), str) and isinstance(row.get("api_url"), str):
                    self._set_region(row["region"], row["api_url"])
            return
        r = _RESOURCE_PATH.fullmatch(p)
        if not r or r.group(3) is not None:
            return
        if r.group(2) is None:
            if m == "POST":
                self._learn_row(answer)
            elif m == "GET":
                if isinstance(answer, list):
                    rows = answer
                elif isinstance(answer, dict) and isinstance(answer.get("rows"), list):
                    rows = answer["rows"]
                else:
                    rows = []
                for row in rows:
                    self._learn_row(row)
            return
        if m in ("GET", "PATCH") and isinstance(answer, dict) and answer.get("id") == r.group(2):
            self._learn_row(answer)

    def failed(self, host: str, path: str, verdict: RegionalVerdict) -> None:
        """After a call failed on ``host``: what to remember about it."""
        with self._lock:
            if verdict.down:
                self._down[host] = clock.now() + DOWN_S
            if verdict.forget:
                rid = routed_id(path)
                if rid and self._ids.get(rid) == host:
                    del self._ids[rid]

    def is_down(self, host: str) -> bool:
        """Whether ``host`` was unreachable within the last DOWN_S."""
        until = self._down.get(host)
        if until is None:
            return False
        if until > clock.now():
            return True
        self._down.pop(host, None)
        return False

    def host_of(self, rid: str) -> Optional[str]:
        """The remembered host of a resource, if any."""
        return self._ids.get(rid)

    def host_of_region(self, region: str) -> Optional[str]:
        """The host the map holds for a region, if any."""
        return self._regions.get(region)

    def holds_host(self, host: str) -> bool:
        """Whether ``host`` is one the region map holds (the seed's or GET
        /v1/regions')."""
        with self._lock:
            return host in self._regions.values()

    def _usable(self, host: Optional[str]) -> str:
        return host if host and host != self.home and not self.is_down(host) else self.home

    def _set_region(self, region: str, host: str) -> None:
        o = regional_host(self.home, host)
        if o:
            self._regions[region] = o

    def _learn_row(self, row: Any) -> None:
        from . import _pinnable_origin
        if not isinstance(row, dict):
            return
        rid = row.get("id")
        if not isinstance(rid, str) or not _ROUTED_ID.fullmatch(rid):
            return
        region = row.get("region")
        told = row.get("api_url")
        # The row's api_url picks among the hosts the map already holds; a host
        # the map does not hold is never used.
        from_row = _pinnable_origin(self.home, told) if isinstance(told, str) else None
        with self._lock:
            if from_row is not None and (from_row == self.home or from_row in self._regions.values()):
                host: Optional[str] = from_row
            else:
                host = self._regions.get(region) if isinstance(region, str) and region else None
            if not host:
                return
            self._ids.pop(rid, None)
            if host == self.home:
                return
            self._ids[rid] = host
            if len(self._ids) > MAX_REMEMBERED:
                self._ids.popitem(last=False)


_shared: Dict[str, RegionalRoutes] = {}
_shared_lock = threading.Lock()


def routes_for(api_url: str, hosted: str, option: Optional[bool], env: Optional[str]) -> Optional[RegionalRoutes]:
    """The routes of a client of ``api_url``, or None when regional routing is
    off for it: on for the hosted API (``hosted``), or for any URL with
    ``option=True``; off with ``option=False`` or an ``env`` of 0/false/off/no."""
    if option is False or (env or "").strip().lower() in ("0", "false", "off", "no"):
        return None
    if option is not True and api_url != hosted:
        return None
    with _shared_lock:
        routes = _shared.get(api_url)
        if routes is None:
            routes = RegionalRoutes(api_url, KNOWN_REGIONAL_HOSTS if api_url == hosted else None)
            _shared[api_url] = routes
        return routes


def _reset_for_tests() -> None:
    """Tests only: forget every learned route."""
    with _shared_lock:
        _shared.clear()
