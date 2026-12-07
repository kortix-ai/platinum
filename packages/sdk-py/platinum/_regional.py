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
The host of a region comes from the API: ``api_url`` on each GET /v1/regions row
and on each sandbox row. KNOWN_REGIONAL_HOSTS seeds the map for the hosted API so
that the first create needs no extra round trip; whatever the API says replaces
the seed. A create naming a region the map does not know reads GET /v1/regions
first (at most once per REGIONS_TTL_S).

SAFETY
- On only for the hosted API (DEFAULT_API_URL). A client given any other
  api_url keeps every call on it unless it sets ``regional_routing=True``.
  ``regional_routing=False`` or PLATINUM_REGIONAL_ROUTING=0 turns it off;
  handles then pin to ``api_url`` exactly as before.
- A host receives the bearer only if ``_pinnable_origin`` accepts it.
- A call that fails on a regional host is sent to the default host once:
  a connection that never opened (DNS, refused): any call, since nothing
  reached the server; that host is then skipped for DOWN_S;
  a dropped connection, or a 5xx: idempotent calls only;
  the resource is not there (404 sandbox_not_found / not_found), or a create
  was refused (any 404, 409 cross_region_in_process): any call, since the
  regional control plane did nothing; the resource's remembered host is
  forgotten.
  A client-side timeout is not sent again elsewhere: its time is spent.
"""

from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from types import MappingProxyType
from typing import Any, Awaitable, Callable, Dict, Mapping, Optional

from ._retry import failed_to_connect

#: Regions of the hosted API and the API host that serves each one. A seed:
#: ``api_url`` from the API (GET /v1/regions, sandbox rows) replaces it.
#: eu-west is served by the default host itself.
KNOWN_REGIONAL_HOSTS: Mapping[str, str] = MappingProxyType({
    "us-east": "https://us-east.api.platinum.dev",
    "eu-west": "https://api.platinum.dev",
})

#: Seconds a regional host that could not be reached is skipped.
DOWN_S = 5 * 60.0
#: Seconds between GET /v1/regions reads a create naming an unknown region may cause.
REGIONS_TTL_S = 10 * 60.0
#: Resources remembered per default host, oldest dropped first.
MAX_REMEMBERED = 10_000


class _Clock:
    """Replaceable in tests. Not public API."""
    now = staticmethod(time.monotonic)


clock = _Clock()

_IDEMPOTENT = frozenset({"GET", "HEAD", "OPTIONS", "DELETE"})
# /v1/sandboxes or /v1/browsers, then an optional id segment and the rest.
_RESOURCE_PATH = re.compile(r"^/v1/(sandboxes|browsers)(?:/([A-Za-z0-9_-]+))?(/[^?]*)?(?:\?.*)?$")
# Only these are routed by id: everything else under those collections
# (profiles, credentials, extensions, signing-keys, events, from-snapshot…) is
# global or region-agnostic and never matches.
_ROUTED_ID = re.compile(r"^(sbx|brw)_[A-Za-z0-9]+$")
# The 404 codes that say the sandbox or browser itself is not on this control
# plane. Others (path_not_found, process_not_found, snapshot_not_found…) are
# answers about something inside a resource the host does serve.
_RESOURCE_MISSING = frozenset({"sandbox_not_found", "browser_not_found", "not_found"})


def regional_fallback(err: BaseException, method: str, create: bool = False) -> Optional[str]:
    """Whether a call that failed on a regional host goes to the default host,
    and what the failure says: ``"unreachable"`` (skip the host for a while),
    ``"missing"`` (forget where the resource lives), ``"failed"`` (just this
    call). None: the failure stands. ``create`` marks a POST that creates."""
    from . import PlatinumConnectionError, PlatinumError, PlatinumTimeoutError
    if not isinstance(err, PlatinumError) or isinstance(err, PlatinumTimeoutError):
        return None
    idempotent = method.upper() in _IDEMPOTENT
    if isinstance(err, PlatinumConnectionError):
        if failed_to_connect(err):
            return "unreachable"
        return "failed" if idempotent else None
    if err.status == 404 and (create or not err.code or err.code in _RESOURCE_MISSING):
        return "missing"
    if err.status == 409 and err.code == "cross_region_in_process":
        return "missing"
    if err.status >= 500 and idempotent:
        return "failed"
    return None


def create_region(method: str, path: str, body: Any) -> Optional[str]:
    """The region a create names: POST /v1/sandboxes or /v1/browsers with a
    string ``region`` in the body. None for any other call."""
    if method.upper() != "POST":
        return None
    m = _RESOURCE_PATH.match(path)
    if not m or m.group(2) is not None or m.group(3) is not None:
        return None
    region = body.get("region") if isinstance(body, dict) else None
    return region if isinstance(region, str) and region else None


def routed_id(path: str) -> Optional[str]:
    """The sandbox or browser id a call is about, when it is one routed by id."""
    m = _RESOURCE_PATH.match(path)
    rid = m.group(2) if m else None
    return rid if rid is not None and _ROUTED_ID.match(rid) else None


def _pinnable(home: str, host: Any) -> Optional[str]:
    from . import _pinnable_origin
    return _pinnable_origin(home, host)


class RegionalRoutes:
    """Where calls go, for every client of one default host in this process:
    region -> host, resource id -> host, and the hosts that could not be reached."""

    def __init__(self, home: str, seed: Optional[Mapping[str, str]] = None):
        self.home = home
        self._regions: Dict[str, str] = {}
        self._ids: "OrderedDict[str, str]" = OrderedDict()
        self._down: Dict[str, float] = {}
        self._regions_read_at = float("-inf")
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
        """Whether a create naming ``region`` should read GET /v1/regions first."""
        return region not in self._regions and clock.now() - self._regions_read_at >= REGIONS_TTL_S

    def _claim_read(self) -> bool:
        with self._lock:
            if clock.now() - self._regions_read_at < REGIONS_TTL_S:
                return False
            self._regions_read_at = clock.now()
            return True

    def read_regions(self, read: Callable[[], Any]) -> None:
        """Reads the region map once per window, however many threads ask at
        the same time. A failed read counts as a read: the map keeps what it had."""
        if not self._claim_read():
            return
        try:
            read()
        except Exception:
            pass

    async def aread_regions(self, read: Callable[[], Awaitable[Any]]) -> None:
        """Async twin of :meth:`read_regions`."""
        if not self._claim_read():
            return
        try:
            await read()
        except Exception:
            pass

    def learn(self, path: str, answer: Any) -> None:
        """Learns where resources and regions live from an answer to ``path``."""
        p = path.split("?", 1)[0]
        if p == "/v1/regions":
            if isinstance(answer, list):
                for row in answer:
                    if isinstance(row, dict) and isinstance(row.get("region"), str) and isinstance(row.get("api_url"), str):
                        self._set_region(row["region"], row["api_url"])
            return
        if not _RESOURCE_PATH.match(p):
            return
        if isinstance(answer, list):
            rows = answer
        elif isinstance(answer, dict) and isinstance(answer.get("rows"), list):
            rows = answer["rows"]
        else:
            rows = [answer]
        for row in rows:
            self._learn_row(row)

    def failed(self, host: str, path: str, why: str) -> None:
        """After a call failed on ``host``: what to remember about it."""
        with self._lock:
            if why == "unreachable":
                self._down[host] = clock.now() + DOWN_S
            if why == "missing":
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

    def _usable(self, host: Optional[str]) -> str:
        return host if host and host != self.home and not self.is_down(host) else self.home

    def _set_region(self, region: str, host: str) -> None:
        o = _pinnable(self.home, host)
        if o:
            self._regions[region] = o

    def _learn_row(self, row: Any) -> None:
        if not isinstance(row, dict):
            return
        rid = row.get("id")
        if not isinstance(rid, str) or not _ROUTED_ID.match(rid):
            return
        region = row.get("region")
        named = region if isinstance(region, str) and region else None
        told = row.get("api_url")
        from_row = _pinnable(self.home, told) if isinstance(told, str) else None
        with self._lock:
            # The row's own api_url is the server's answer for its region too.
            if from_row and named:
                self._regions[named] = from_row
            host = from_row or (self._regions.get(named) if named else None)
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
