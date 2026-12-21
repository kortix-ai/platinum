"""Platinum Python SDK — client for hardware-isolated sandbox microVMs.

Quick start:

    from platinum import Platinum
    dn = Platinum(token="pt_live_...", api_url="https://api.platinum.dev")

    sbx = dn.sandboxes.create(template="pt-base", wait_for_running=True)
    print(sbx.exec(["uname", "-a"]).stdout)
    print(sbx.expose(8000)["url"])
    sbx.delete()

Inline declarative image — build + boot in one call (cache-hit on repeat):

    from platinum import Platinum, Template
    image = Template.from_python_image("3.12-slim").pip_install(["fastapi", "uvicorn"])
    sbx = dn.sandboxes.create(image=image, env={"PORT": "8080"},
                              wait_for_running=True, wait_timeout_ms=600_000)

The client is synchronous (httpx.Client). A request the server refused before
doing any work, or asked to be retried, is retried (``retries``, default 3).
"""

from __future__ import annotations

import copy
import base64
import codecs
import json as _json
import concurrent.futures
import os
import re
import threading
import time
import warnings
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Optional, Set, Tuple, Union, cast
from urllib.parse import quote as _url_quote

import httpx
from ._retry import budget as retry_budget, delay as retry_delay, note_response, resendable, retries_option, runtime, should_retry, told_to_retry
from ._retry import _IDEMPOTENT as _IDEMPOTENT_METHODS
from ._regional import KNOWN_REGIONAL_HOSTS, RegionalRoutes, create_region, is_bare_resource, regional_fallback, routed_id, routes_for as _routes_for

__all__ = [
    "Platinum", "Sandbox", "Template", "ExecResult",
    # managed processes
    "Process", "ProcessLogs", "ProcessEvent",
    # errors
    "PlatinumError", "ValidationError", "AuthenticationError", "ForbiddenError",
    "NotFoundError", "ConflictError", "RateLimitError", "ServerError",
    "PlatinumTimeoutError", "PlatinumConnectionError",
    "AtomicReplaceUnsupportedError",
    "VolumeNotFoundError", "VolumeExistsError", "VolumeBusyError", "VolumeLockedError", "QuotaExceededError",
    "ReadOnlyMountError", "CommitFailedError",
    # volumes
    "Volume", "VolumeMountSpec", "VolumeUploader", "SandboxVolume",
    "ALL_TRAFFIC",
    "serialize_network",
    # exec
    "MAX_EXEC_TIMEOUT_MS",
    # runners
    "Runner", "RUNNER_SIZES", "RUNNER_IMAGES", "TTL_MIN_SECONDS", "TTL_MAX_SECONDS",
    "CACHE_TAG_PATTERN", "MAX_CACHES_PER_RUNNER", "CACHE_SIZE_GB_MAX", "RUNNER_FINISH_OUTCOMES",
    # regional routing
    "KNOWN_REGIONAL_HOSTS",
]

# Default per-request timeout (seconds). File bulk I/O overrides per call.
_DEFAULT_TIMEOUT = 60.0
# The hosted control plane, used when neither api_url nor PLATINUM_API_URL /
# PT_API_URL names another one.
DEFAULT_API_URL = "https://api.platinum.dev"

_Bytes = Union[bytes, bytearray, str]


#: The longest an ``exec`` / ``sh`` / ``run_code`` call can actually run.
#:
#: This is the EDGE's budget, not a product choice. The hosted API sits behind a
#: reverse proxy whose ``response_header_timeout`` is 90 s, itself under the
#: CDN's ~100 s origin ceiling. A request the origin has not answered by then
#: has its response replaced with an HTML error page, so a typed client gets
#: markup and no ``code``. Measured against the hosted API: a 30 s command
#: returned in 30.2 s, a 110 s command died at 90.2 s with an HTML 504.
#:
#: A larger ``timeout_ms`` is not refused — the API accepts it and clamps the
#: command's deadline to this, then reports the clamp on the result
#: (``timeout_ms`` / ``timeout_ms_clamped``). Nothing that runs inside the
#: budget changes. Past it you get a normal timed-out ``ExecResult`` instead of
#: an edge error page.
#:
#: Work that genuinely needs longer belongs on ``sbx.process`` — a managed
#: process is started in one short request, outlives it, and is polled for
#: output.
MAX_EXEC_TIMEOUT_MS = 85_000


#: Redirects one strict call follows; the next one is refused (httpx's own limit).
_MAX_REDIRECTS = 20
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})


def _same_origin(a: httpx.URL, b: httpx.URL) -> bool:
    return (a.scheme, a.host, a.port) == (b.scheme, b.host, b.port)


def _origin_of(url: httpx.URL) -> str:
    return f"{url.scheme}://{url.netloc.decode('ascii')}"


def _next_hop(method: str, path: str, r: httpx.Response, seen: Set[Tuple[str, str]],
              followed: int) -> httpx.Request:
    """The request redirect number ``followed`` of a strict call asks for, or
    the error that refuses it: no Location, credentials in the URL, another
    origin, past the limit, or back to a request already sent. ``seen`` gains the new request."""
    status = r.status_code
    where = f"{method} {path} -> {status}"
    nxt = r.next_request
    if not (r.headers.get("location") or "").strip() or nxt is None:
        raise PlatinumError(status, None, f"{where}: a redirect with no Location", "invalid_redirect")
    if nxt.url.userinfo:
        raise PlatinumError(status, None, f"{where}: a redirect to a URL with credentials in it", "invalid_redirect")
    if not _same_origin(r.request.url, nxt.url):
        raise _cross_origin_redirect(method, path, status, nxt.url)
    if followed > _MAX_REDIRECTS:
        raise PlatinumError(status, None, f"{where}: more than {_MAX_REDIRECTS} redirects", "too_many_redirects")
    key = _request_key(nxt.method, nxt.url)
    if key in seen:
        raise PlatinumError(status, None, f"{where}: a redirect back to {nxt.method} {nxt.url.raw_path.decode()}",
                            "redirect_loop")
    seen.add(key)
    return nxt


def _request_key(method: str, url: httpx.URL) -> Tuple[str, str]:
    """What a request sends: its method, origin and wire target. Spellings that
    send the same request (a fragment, no path for ``/``, a default port) share
    one key."""
    return (method.upper(), _origin_of(url) + url.raw_path.decode("ascii"))


def _answer(r: httpx.Response) -> Any:
    try:
        return r.json()
    except Exception:
        return r.text


def _cross_origin_redirect(method: str, path: str, status: int, to: httpx.URL) -> "PlatinumError":
    """A redirect a strict call refuses: following it would send the body
    (a git token, a secret variable) to another origin."""
    where = f"{to.scheme}://{to.netloc.decode()}"
    return PlatinumError(0, {"status": status, "location_origin": where},
                         f"{method} {path} -> {status}: refused a redirect to another origin ({where})",
                         "cross_origin_redirect")


def _maybe_made(err: "PlatinumError", method: str) -> bool:
    """A 503 to a change the server did not mark retryable: it may have been made."""
    return (err.status == 503 and method.upper() not in _IDEMPOTENT_METHODS
            and told_to_retry(err) is None)


def _attach_idempotency_key(error: "PlatinumError", headers: Optional[Dict[str, str]]) -> None:
    """Keep the key a failed request carried on its error, so a key the SDK
    minted is never lost together with the response."""
    key = (headers or {}).get("idempotency-key")
    if key and error.idempotency_key is None:
        error.idempotency_key = key


class PlatinumError(Exception):
    """Base class for everything the SDK raises.

    Raised directly on client-side terminal conditions (status=0 — e.g. a wait
    timeout or a terminal sandbox state); HTTP failures raise the matching
    subclass below. ``.code`` carries the API's machine-readable error code
    (e.g. ``sandbox_not_running``) — the API guarantees one on every error body.
    """

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.status = status
        self.body = body
        self.code = code
        #: The Idempotency-Key the failed request carried, when it sent one.
        #: When the outcome is unknown (lost response, timeout, 5xx), resend
        #: the call with the same key to recover the same operation.
        self.idempotency_key: Optional[str] = None


class ValidationError(PlatinumError):
    """400/422 — request body or params failed validation. ``body`` carries the
    API's structured detail (zod issues)."""


class AuthenticationError(PlatinumError):
    """401 — missing/invalid/revoked API key."""


class ForbiddenError(PlatinumError):
    """403 — authenticated but not allowed (scope or role)."""


class NotFoundError(PlatinumError):
    """404 — sandbox/template/resource does not exist (or was deleted)."""


class ConflictError(PlatinumError):
    """409 — valid request, wrong state (``sandbox_not_running``, name taken,
    operation already in progress). Branch on ``.code``."""


class RateLimitError(PlatinumError):
    """429 — rate limited, still, after the client's retries (``retries``,
    default 3); back off using ``retry_after_seconds`` when the server provided it."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = None,
                 retry_after_seconds: Optional[int] = None):
        super().__init__(status, body, message, code)
        self.retry_after_seconds = retry_after_seconds


class ServerError(PlatinumError):
    """5xx — the API or data plane failed; the request may or may not have
    taken effect."""


class PlatinumTimeoutError(PlatinumError):
    """Client-side timeout — the HTTP request hit the SDK's own deadline, or a
    wait helper (wait_running/wait_state/Template.build) expired. status == 0."""

    def __init__(self, body: Any, message: str, code: str = "client_timeout"):
        super().__init__(0, body, message, code)


class AtomicReplaceUnsupportedError(PlatinumError):
    """The CONTROL PLANE cannot do an atomic replace: it has no
    ``PUT /v1/sandboxes/{id}/files/atomic`` route and answered the route itself
    with a 404.

    Deliberately not a silent downgrade. Asked for as a query flag on the
    ordinary write, an atomic replace would have been IGNORED by an older
    control plane, which would then have done the in-place write the caller was
    trying to avoid and returned 200 — and by the time anything could be
    checked, the unsafe write had already happened. A separate route cannot be
    misread that way: it is either there or it is a 404.

    Distinct from a 409 ``atomic_write_unsupported`` (:class:`ConflictError`),
    which means the control plane does support it but this sandbox's in-VM agent
    predates the guest verb — rebuild the template for that one. Here the fix is
    to upgrade the control plane, or to call ``files.write()`` and accept a
    non-atomic in-place write.
    """

    def __init__(self, status: int, body: Any, message: str):
        super().__init__(status, body, message, "atomic_replace_unsupported")


class PlatinumConnectionError(PlatinumError):
    """Transport failure — DNS, refused connection, TLS, socket reset.
    status == 0; ``__cause__`` carries the underlying httpx error."""

    def __init__(self, body: Any, message: str):
        super().__init__(0, body, message, "connection_error")


# ── Volumes: the closed error set, keyed on ``code`` ──
# Each one subclasses the status class it arrives as, so existing
# ``except ConflictError`` / ``except NotFoundError`` handlers keep matching.


def _body_field(body: Any, key: str) -> Any:
    return body.get(key) if isinstance(body, dict) else None


class VolumeNotFoundError(NotFoundError):
    """404 ``volume_not_found``."""


class VolumeExistsError(ConflictError):
    """409 ``volume_exists`` — the name is taken (unique per org, case-insensitively)."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = "volume_exists"):
        super().__init__(status, body, message, code)
        self.volume_name: Optional[str] = _body_field(body, "name")


class VolumeBusyError(ConflictError):
    """409 ``volume_busy``. A pull or detach found processes holding the mount
    (``holders``: ``[{pid, comm, kind, path}]``), or a volume delete found live
    mounts (``mounts``)."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = "volume_busy"):
        super().__init__(status, body, message, code)
        self.holders: List[Dict[str, Any]] = _body_field(body, "holders") or []
        self.mounts: List[Dict[str, Any]] = _body_field(body, "mounts") or []


class QuotaExceededError(ForbiddenError):
    """403 ``quota_exceeded``. ``limit`` says which: ``volumes``, ``bytes`` or ``mounts``."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = "quota_exceeded"):
        super().__init__(status, body, message, code)
        self.limit: Optional[str] = _body_field(body, "limit")
        self.max: Optional[int] = _body_field(body, "max")


class ReadOnlyMountError(ConflictError):
    """409 ``read_only_mount`` — commit on a mount attached read-only."""


class CommitFailedError(ServerError):
    """503 ``commit_failed``. Always retryable; the SDK already retried a few
    times before raising it."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = "commit_failed",
                 retry_after_seconds: Optional[int] = None):
        super().__init__(status, body, message, code)
        retryable = _body_field(body, "retryable")
        self.retryable: bool = True if retryable is None else bool(retryable)
        self.retry_after_seconds = retry_after_seconds


class VolumeLockedError(ServerError):
    """503 ``volume_locked``. A volume the create mounts was locked by another
    operation past the lock timeout; nothing was created. Retry shortly."""

    def __init__(self, status: int, body: Any, message: str, code: Optional[str] = "volume_locked",
                 retry_after_seconds: Optional[int] = None):
        super().__init__(status, body, message, code)
        self.retryable: bool = True
        self.retry_after_seconds = retry_after_seconds


_VOLUME_ERRORS: Dict[str, Any] = {
    "volume_not_found": VolumeNotFoundError,
    "volume_exists": VolumeExistsError,
    "volume_busy": VolumeBusyError,
    "quota_exceeded": QuotaExceededError,
    "read_only_mount": ReadOnlyMountError,
}


def _error_from_response(method: str, path: str, status: int, body: Any,
                         retry_after_seconds: Optional[int] = None) -> PlatinumError:
    """Build the right subclass for an HTTP status, folding the API's ``code``
    and human message into str(err) so a bare log line is actionable."""
    code = body.get("code") if isinstance(body, dict) else None
    detail = None
    if isinstance(body, dict):
        detail = body.get("error") or body.get("message")
    elif isinstance(body, str) and body:
        detail = body[:300]
    message = f"{method} {path} -> {status}"
    if code:
        message += f" [{code}]"
    if detail and isinstance(detail, str):
        message += f": {detail}"
    if code == "volume_locked":
        return VolumeLockedError(status, body, message, code, retry_after_seconds)
    if code == "commit_failed":
        return CommitFailedError(status, body, message, code, retry_after_seconds)
    if code in _VOLUME_ERRORS:
        return cast(PlatinumError, _VOLUME_ERRORS[code](status, body, message, code))
    if status in (400, 422):
        return ValidationError(status, body, message, code)
    if status == 401:
        return AuthenticationError(status, body, message, code)
    if status == 403:
        return ForbiddenError(status, body, message, code)
    if status == 404:
        return NotFoundError(status, body, message, code)
    if status == 409:
        return ConflictError(status, body, message, code)
    if status == 429:
        return RateLimitError(status, body, message, code, retry_after_seconds)
    if status >= 500:
        return ServerError(status, body, message, code)
    return PlatinumError(status, body, message, code)


def _atomic_route_missing(route: str, cause: PlatinumError) -> AtomicReplaceUnsupportedError:
    """The 404 that means "this control plane has no atomic replace"."""
    return AtomicReplaceUnsupportedError(
        cause.status, cause.body,
        f"PUT {route} -> 404: this control plane has no atomic-replace endpoint — "
        "upgrade it, or call files.write() without atomic=True and accept an in-place write")


@dataclass
class ExecResult:
    """Result of exec/sh/run_code. stdout/stderr are ALWAYS strings — the
    in-VM agent omits empty fields on the wire and the SDK normalizes them."""

    stdout: str
    stderr: str
    exit_code: int
    error: Optional[str] = None
    # run_code only — wall time measured by the API / language that actually ran.
    duration_ms: Optional[int] = None
    lang: Optional[str] = None
    #: The deadline the API actually applied, in ms. Only sent when it differs
    #: from the one asked for; see ``MAX_EXEC_TIMEOUT_MS``.
    timeout_ms: Optional[int] = None
    #: True when ``timeout_ms`` above is a clamped-down version of what this
    #: call asked for. ``None`` whenever the request was honoured as sent.
    timeout_ms_clamped: Optional[bool] = None
    #: run_code with ``context`` only: the cell's outputs, each ``{"type", "data"}``
    #: (the last expression as text/plain, plus text/html, text/markdown or
    #: image/png when it offers them; matplotlib figures as image/png, base64).
    results: Optional[List[Dict[str, str]]] = None
    #: run_code with ``context`` only: ``{"name", "value", "traceback"}`` of the
    #: exception the cell raised, or None. ``ContextLost``: the interpreter exited.
    exception: Optional[Dict[str, str]] = None
    #: run_code with ``context`` only: this call started the context's
    #: interpreter, so earlier state is gone (first use, reset, or a cold boot).
    context_started: Optional[bool] = None
    #: run_code with ``context`` only: the cell was interrupted at the deadline.
    timed_out: Optional[bool] = None

    def check(self) -> "ExecResult":
        """Raise if exit_code != 0 (analogous to subprocess.check_output)."""
        if self.exit_code != 0:
            raise PlatinumError(0, self, f"exec exit_code={self.exit_code}: {self.stderr or self.error}",
                                "exec_nonzero_exit")
        return self


# ───────────────────────── client ─────────────────────────


def _is_loopback(host: str) -> bool:
    return (host == "localhost" or host.endswith(".localhost") or host == "::1"
            or re.fullmatch(r"127(\.\d{1,3}){3}", host) is not None)


def _is_ip(host: str) -> bool:
    return ":" in host or re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", host) is not None


def _pinnable_origin(configured: str, candidate: Any) -> Optional[str]:
    """The normalized ``candidate`` when a client configured for ``configured``
    may send its bearer there, else None. Twin of sdk-ts ``src/origin.ts``.

    ``api_url`` on a sandbox is server-supplied and ``_for_origin`` hands it the
    token. Security review 2026-10-22: a control plane without
    PT_PUBLIC_API_URL advertises ``https://api.platinum.dev``, so a client on
    ``http://localhost:3000`` sent its token to production; a cleartext or
    off-domain value was followed the same way. The documented layouts only
    need names under the configured host's parent domain (api.platinum.dev <->
    us-east.api.platinum.dev, www -> api, <region>.<PT_API_HOST>), so a pin
    requires: https (http only for loopback, or when the user configured
    plaintext), no userinfo, and the configured host, a name under its parent
    domain, or loopback on both sides. A refused origin keeps the handle on the
    configured endpoint, which proxies sandbox calls to the owning region.
    """
    if not isinstance(candidate, str):
        return None
    o = candidate.strip().rstrip("/")
    try:
        home, target = httpx.URL(configured), httpx.URL(o)
    except Exception:
        return None
    if target.userinfo:
        return None
    host, home_host = (target.host or "").lower(), (home.host or "").lower()
    if not host:
        return None
    if target.scheme == "http":
        if not _is_loopback(host) and home.scheme != "http":
            return None
    elif target.scheme != "https":
        return None
    if host == home_host or (_is_loopback(host) and _is_loopback(home_host)):
        return o
    if _is_ip(host) or _is_ip(home_host):
        return None
    labels = home_host.split(".")
    parent = ".".join(labels[1:]) if len(labels) > 2 else home_host
    return o if host == parent or host.endswith("." + parent) else None


# Browser create and resume wait server-side for the sandbox (up to 120 s) and
# then for CDP (up to 90 s), inside the API's 255 s request cap. The client waits
# past that cap, or longer when its own timeout is longer.
_BROWSER_WAIT_S = 260.0


def _browser_wait(client: Any) -> float:
    return max(_BROWSER_WAIT_S, float(getattr(client, "_timeout", 0) or 0))


def _metadata_query(metadata: Optional[Dict[str, str]]) -> Dict[str, str]:
    """``{"owner": "u1"}`` as the ``metadata[owner]=u1`` query a browser list filters on. An empty
    value raises: the query drops empty values, and a filter dropped on the way lists every row."""
    out: Dict[str, str] = {}
    for k, v in (metadata or {}).items():
        if not isinstance(v, str) or not v:
            raise ValueError(f"metadata filter {k}: give a non-empty string value")
        out[f"metadata[{k}]"] = v
    return out


class Platinum:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = _DEFAULT_TIMEOUT,
                 transport: Optional[httpx.BaseTransport] = None,
                 retries: int = 3,
                 regional_routing: Optional[bool] = None):
        """``transport`` injects an httpx transport (e.g. ``httpx.MockTransport``
        in tests) — the counterpart of the TS SDK's ``fetch`` option.

        ``retries`` (default 3, 0 disables) resends a request the server
        refused or asked to be retried (its ``Should-Retry`` / ``retryable``
        signal; else a 429 or 503, a 502/504 or a dropped connection on
        GET/HEAD/OPTIONS/DELETE, or a connection that never opened), with
        exponential backoff and jitter within the request's timeout. A
        streamed body is sent once.

        ``regional_routing`` sends each call about a sandbox or browser
        straight to the API host of its region (e.g.
        ``https://us-east.api.platinum.dev``), and a create that names a region
        to that region's host, instead of through the default host, which
        forwards them. Default: on for the hosted API
        (``https://api.platinum.dev``), off for any other ``api_url``.
        ``False`` (or the environment variable PLATINUM_REGIONAL_ROUTING=0)
        keeps every call on ``api_url``, except a sandbox handle's, which pins
        to the sandbox's ``api_url`` as before. A call the regional host cannot
        serve goes to the default host once (see ``platinum/_regional.py``)."""
        self._retries = retries_option(retries)
        self._timeout = timeout
        self.token = token or os.environ.get("PT_TOKEN")
        if not self.token:
            raise ValueError("Platinum(token=...) or PT_TOKEN env required")
        self.api_url = (api_url or os.environ.get("PLATINUM_API_URL") or os.environ.get("PT_API_URL")
                        or DEFAULT_API_URL).rstrip("/")
        # Where calls go when regional routing is on (None: off). Shared by
        # every client of the same default host in this process, so a client
        # made per call still routes a resource another client created; a
        # pinned client (_for_origin, a copy) shares it too.
        self._routes: Optional[RegionalRoutes] = _routes_for(
            self.api_url, DEFAULT_API_URL, regional_routing, os.environ.get("PLATINUM_REGIONAL_ROUTING"))
        # Retries live in request() (_retry.py), never in the transport.
        # follow_redirects matches fetch() in the TS SDK, so a 307/308 from the
        # API is transparent instead of surfacing as an exception.
        self._http = httpx.Client(timeout=timeout, follow_redirects=True,
                                  headers={"authorization": f"Bearer {self.token}"},
                                  transport=transport)
        self._origins: dict[str, "Platinum"] = {}
        self._bind_namespaces()

    def _for_origin(self, origin: Optional[str]) -> "Platinum":
        """This client, addressed at another API origin. Same token, same HTTP
        session, same timeouts; only ``api_url`` differs. Sandbox handles use it
        to pin themselves to the control plane that owns the sandbox (``api_url``
        on the sandbox object) so exec/files/processes never cross regions.
        Returns ``self`` for a missing or identical origin — every single-region
        deployment — so nothing changes there. The origin is server-supplied
        and gets this client's token, so it must pass ``_pinnable_origin``;
        one that fails also returns ``self``."""
        raw = origin.strip().rstrip("/") if isinstance(origin, str) else ""
        if not raw or raw == self.api_url:
            return self
        o = _pinnable_origin(self.api_url, raw)
        if not o or o == self.api_url:
            return self
        # With regional routing on, a handle pins only to the default host or a
        # host the region map holds (the seed's or GET /v1/regions'), never to
        # any other name a row carries. Off, the rule above is the whole rule.
        routes = self._routes
        if routes is not None and o != routes.home and not routes.holds_host(o):
            return self
        pinned = self._origins.get(o)
        if pinned is None:
            # Shares the HTTP session (token, transport, timeouts) and the
            # per-origin cache. copy.copy alone kept every namespace bound to
            # THIS client, so refresh/wait_state/delete on a regional handle
            # still went to the global endpoint. It shares the routes too: a
            # call it cannot get served there goes to the default host once.
            pinned = copy.copy(self)
            pinned.api_url = o
            pinned._bind_namespaces()
            self._origins[o] = pinned
        return pinned

    def _origin_for(self, routes: RegionalRoutes, method: str, path: str, body: Any) -> str:
        """The origin a call starts on when regional routing is on. A pinned
        client stays on its own origin unless that host was unreachable."""
        if self.api_url != routes.home:
            return routes.home if routes.is_down(self.api_url) else self.api_url
        region = create_region(method, path, body)
        if region is not None and routes.needs_regions(region):
            routes.read_regions(lambda: self._call(0, "GET", "/v1/regions", timeout=5.0))
        return routes.host_for(method, path, body)

    def _bind_namespaces(self) -> None:
        # The namespaces hold the client they were built with, so a client
        # addressed at another origin needs its own (see _for_origin).
        self.sandboxes = _Sandboxes(self)
        self.templates = _Templates(self)
        self.workers = _Workers(self)
        self.regions = _Regions(self)
        self.health = _Health(self)
        self.webhooks = _Webhooks(self)
        self.browsers = _Browsers(self)
        #: Snapshots by id: find or delete one after its sandbox is gone. See :class:`_Snapshots`.
        self.snapshots = _Snapshots(self)
        self.secrets = _Secrets(self)
        #: Runners: sandboxes sized, imaged and placed for CI work by the API.
        self.runners = _Runners(self)
        self.auth = _Auth(self)
        #: Volumes: named, versioned filesystems you mount into sandboxes or
        #: reach directly with ``vol.files``. See :class:`Volume`.
        self.volumes = _Volumes(self)
        #: Apps: long-running services built from a repository or an image. See :class:`AppsAPI`.
        self.apps = AppsAPI(self)

    def __enter__(self) -> "Platinum":
        return self

    def __exit__(self, *a: object) -> None:
        self._http.close()

    def close(self) -> None:
        self._http.close()

    @classmethod
    def from_oidc(cls, token: str, api_url: Optional[str] = None,
                  timeout: float = _DEFAULT_TIMEOUT,
                  transport: Optional[httpx.BaseTransport] = None,
                  retries: int = 3,
                  org_id: Optional[str] = None,
                  regional_routing: Optional[bool] = None) -> "Platinum":
        """Exchange a CI job's OIDC token for a short-lived key
        (``auth.oidc_exchange``) and return a client that uses it — for CI
        jobs that hold no Platinum key at all. ``org_id`` as for
        ``oidc_exchange``."""
        with cls(token="oidc-exchange", api_url=api_url, timeout=timeout,
                 transport=transport, retries=retries, regional_routing=regional_routing) as anon:
            minted = anon.auth.oidc_exchange(token, org_id=org_id)
        return cls(token=minted["api_key"], api_url=api_url, timeout=timeout,
                   transport=transport, retries=retries, regional_routing=regional_routing)

    # ──────────── low-level request (escape hatch) ────────────
    def request(self, method: str, path: str, *,
                json: Optional[dict[str, Any]] = None,
                query: Optional[Dict[str, Any]] = None,
                content: Optional[Any] = None,
                files: Optional[Dict[str, Any]] = None,
                data: Optional[Dict[str, Any]] = None,
                headers: Optional[Dict[str, str]] = None,
                raw: bool = False,
                raw_response: bool = False,
                timeout: Optional[float] = None) -> Any:
        """Issue a raw request. Returns parsed JSON, raw ``bytes`` when
        ``raw=True``, or the ``httpx.Response`` when ``raw_response=True``. Drops ``None``/empty query values. Redirects are followed
        (like fetch in the TS SDK); any status >= 400 raises the matching
        PlatinumError subclass, and transport failures raise
        PlatinumTimeoutError / PlatinumConnectionError."""
        return self._call(self._retries, method, path, json=json, query=query, content=content, files=files, data=data,
                          headers=headers, raw=raw, raw_response=raw_response, timeout=timeout)

    def _request_once(self, method: str, path: str, **kw: Any) -> Any:
        """One attempt, never retried: for the SDK's own loops that already
        retry (volume uploads and commits), where the client's retries on
        top would multiply the waits. Not resent to the default host either; a
        failure still marks a regional host down, so the loop's next attempt
        goes there."""
        return self._call(0, method, path, single=True, **kw)

    def _request_strict(self, method: str, path: str, *, json: Optional[dict[str, Any]] = None,
                        query: Optional[Dict[str, Any]] = None,
                        timeout: Union[float, httpx.Timeout, None] = None, once: bool = False) -> Any:
        """For calls that carry credentials or change things. A redirect is
        followed only within the origin it was sent to, and only while it is
        sound (see _next_hop). Each hop is its own request with its own
        retries, so a retry resends that hop, never a change an earlier hop
        already made. A change is not sent again after a 503 the server did not
        mark retryable (it may have been made). Reads keep the usual retries.
        ``once``: no request is sent again, whatever the answer."""
        tries = 0 if once else self._retries
        r = self._call(tries, method, path, json=json, query=query, timeout=timeout,
                       strict=True, raw_response=True, single=once)
        seen = {_request_key(method, r.request.url)}
        hop_method, followed, body = method.upper(), 0, json
        while r.status_code in _REDIRECT_STATUSES:
            followed += 1
            nxt = _next_hop(method, path, r, seen, followed)
            # Dropped once a redirect turned the request into a GET; never restored.
            body = body if nxt.method == hop_method else None
            hop_method = nxt.method
            r = self._call(tries, nxt.method, nxt.url.raw_path.decode("ascii"), json=body, timeout=timeout,
                           strict=True, raw_response=True, single=once, pin_origin=_origin_of(nxt.url))
        return _answer(r)

    def _call(self, tries: int, method: str, path: str, *,
                    json: Optional[dict[str, Any]] = None,
                    query: Optional[Dict[str, Any]] = None,
                    content: Optional[Any] = None,
                    files: Optional[Dict[str, Any]] = None,
                    data: Optional[Dict[str, Any]] = None,
                    headers: Optional[Dict[str, str]] = None,
                    raw: bool = False,
                    raw_response: bool = False,
                    timeout: Union[float, httpx.Timeout, None] = None,
                    anonymous: bool = False,
                    single: bool = False,
                    strict: bool = False,
                    pin_origin: Optional[str] = None) -> Any:

        kwargs: dict[str, Any] = {}
        if json is not None:
            kwargs["json"] = json
        if content is not None:
            kwargs["content"] = content
        if files is not None:
            kwargs["files"] = files
        if data is not None:
            kwargs["data"] = data
        if headers is not None:
            kwargs["headers"] = headers
        if query:
            params = {k: v for k, v in query.items() if v is not None and v != ""}
            if params:
                kwargs["params"] = params
        if timeout is not None:
            kwargs["timeout"] = timeout
        # Retries (_retry.py): their waits stay inside the request's timeout.
        once = single or not resendable(content, files)
        if once:
            tries = 0
        deadline = runtime.now() + retry_budget(timeout, self._timeout)
        routes = self._routes
        if pin_origin is not None:
            origin = pin_origin
        else:
            origin = self._origin_for(routes, method, path, json) if routes is not None else self.api_url
        attempt = 0
        while True:
            try:
                try:
                    if anonymous:
                        # Routes that authenticate by their body (the OIDC
                        # exchange) get no authorization header at all.
                        req = self._http.build_request(method, origin + path, **kwargs)
                        req.headers.pop("authorization", None)
                        r = self._http.send(req)
                    elif strict:
                        r = self._http.request(method, origin + path, follow_redirects=False, **kwargs)
                    else:
                        r = self._http.request(method, origin + path, **kwargs)
                except httpx.TimeoutException as e:
                    raise PlatinumTimeoutError(
                        None, f"{method} {path} timed out client-side ({e.__class__.__name__})") from e
                except httpx.HTTPError as e:
                    raise PlatinumConnectionError(None, f"{method} {path} failed: {e}") from e
                if r.status_code >= 400:
                    try:
                        body: Any = r.json()
                    except Exception:
                        body = r.text
                    ra = r.headers.get("retry-after")
                    retry_after = int(ra) if ra and ra.isdigit() else None
                    raise note_response(_error_from_response(method, path, r.status_code, body, retry_after), r.headers)
                break
            except PlatinumError as e:
                # A regional host that could not serve the call: the default
                # host gets it once, within the deadline, before (and apart
                # from) the retries below.
                if routes is not None and origin != routes.home and pin_origin is None:
                    verdict = regional_fallback(e, method, pinned=self.api_url != routes.home,
                                                bare=is_bare_resource(path), routed=routed_id(path) is not None)
                    if verdict is not None:
                        routes.failed(origin, path, verdict)
                        if verdict.resend and not once and runtime.now() < deadline:
                            origin = routes.home
                            continue
                if attempt < tries and should_retry(e, method, path) and not (strict and _maybe_made(e, method)):
                    wait = retry_delay(e, attempt)
                    if runtime.now() + wait <= deadline:
                        runtime.sleep(wait)
                        attempt += 1
                        continue
                _attach_idempotency_key(e, headers)
                raise
        if raw_response:
            return r
        if raw:
            return r.content
        try:
            answer = r.json()
        except Exception:
            return r.text
        if routes is not None:
            routes.learn(method, path, answer)
        return answer

    # Backward-compatible internal alias.
    def _req(self, method: str, path: str, json: Optional[dict[str, Any]] = None) -> Any:
        return self.request(method, path, json=json)

    def me(self) -> dict[str, Any]:
        """Identity + role of the current bearer token."""
        return cast("dict[str, Any]", self.request("GET", "/v1/me"))


def _warn_deprecated(message: str) -> None:
    """Emit a DeprecationWarning attributed to the SDK caller's line."""
    warnings.warn(message, DeprecationWarning, stacklevel=3)


_TYPE_DEPRECATED = ("sandboxes.create(type=...) is ignored by the API and is no longer sent; "
                    "set auto_stop_minutes / auto_archive_days / auto_delete_days instead. "
                    "The parameter will be removed in the next minor release.")
_SNAPSHOT_NAME_DEPRECATED = ("snapshot(name=...) is ignored by the API and is no longer sent. "
                             "The parameter will be removed in the next minor release.")


class _Snapshots:
    """Snapshots by their id alone. A durable snapshot (an organization
    setting) outlives its sandbox; these find and delete it after the sandbox
    is gone. Boot a new sandbox from one with ``sandboxes.from_snapshot()``."""

    def __init__(self, c: "Platinum"):
        self._c = c

    def get(self, snapshot_id: str) -> dict[str, Any]:
        """GET /v1/sandboxes/snapshots/:id. ``sandbox_deleted`` says whether its sandbox is gone."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/snapshots/{_resource_id_segment(snapshot_id, 'sandbox snapshot id')}"))

    def delete(self, snapshot_id: str) -> dict[str, Any]:
        """DELETE /v1/sandboxes/snapshots/:id: its row, its bill and its disk on the host."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/sandboxes/snapshots/{_resource_id_segment(snapshot_id, 'sandbox snapshot id')}"))


class _Sandboxes:
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, *,
               template: Optional[str] = None,
               image: Optional[Union["Template", dict[str, Any]]] = None,
               type: Optional[str] = None,
               region: Optional[str] = None,
               runtime: Optional[str] = None,
               worker: Optional[str] = None,
               pool: Optional[str] = None,
               pool_fallback: Optional[str] = None,
               name: Optional[str] = None,
               cpu: Optional[int] = None,
               ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None,
               gpus: Optional[int] = None,
               gpu_type: Optional[str] = None,
               env: Optional[dict[str, Any]] = None,
               env_vars: Optional[dict[str, Any]] = None,
               ssh_keys: Optional[List[str]] = None,
               language: Optional[str] = None,
               parent_id: Optional[str] = None,
               auto_stop_minutes: Optional[int] = None,
               auto_archive_days: Optional[int] = None,
               auto_delete_days: Optional[int] = None,
               auto_resume: Optional[bool] = None,
               metadata: Optional[dict[str, Any]] = None,
               expose: Optional[list[dict[str, Any]]] = None,
               allow_internet_access: Optional[bool] = None,
               network: Optional[dict[str, Any]] = None,
               secrets: Optional[List[Any]] = None,
               volumes: Optional[Dict[str, Any]] = None,
               ttl_seconds: Optional[int] = None,
               wait_for_running: bool = False,
               wait_timeout_ms: Optional[int] = None) -> "Sandbox":
        """Create a sandbox. Pass ``template`` (pre-built name/id) or ``image``
        (a ``Template`` builder or a raw image-spec dict) — mutually exclusive.

        With ``wait_for_running=True`` the server holds the POST open until the
        sandbox is ``running``. Inline-image builds can run minutes — raise
        ``wait_timeout_ms`` accordingly (e.g. 600_000). The server caps its
        post-boot state hold at 60s; past it the SDK polls until ``running`` or
        ``wait_timeout_ms`` (measured from the call) elapses, so a waited create
        never returns a non-running sandbox: it raises PlatinumTimeoutError on
        the deadline and PlatinumError (code ``terminal_state``) if the sandbox
        fails or is deleted.

        Each ``expose`` entry: ``{"port": int, "public": bool=False,
        "ttl_seconds": int?, "protocol": "http"|"tcp"=http}``. Max 8; the URL(s) fold into the create response.

        ``allow_internet_access=False`` is exactly ``network={"deny_out":
        [ALL_TRAFFIC]}``. Either way the policy is applied to the VM's
        interface BEFORE it boots, so a locked-down sandbox never has a route
        out — not even for the duration of its own boot. See
        :func:`serialize_network` for the ``network`` shape.

        ``secrets``: org secrets this sandbox may spend, attached before it
        boots. Max 16. A bare string is a secret id or name
        (``secrets=["search-api"]``); the object form
        (``{"secret": ..., "alias": ..., "header": ...}``) is for a second
        binding of the same secret or an explicit header. The egress the
        credential needs is DERIVED — each secret's allowed hostnames and the
        header it lands in are added to this sandbox's policy and applied to
        the interface BEFORE first boot, so the box is never up with the
        destination reachable and the credential absent. An entry that cannot
        be resolved (unknown secret, header the secret does not permit, a
        duplicate alias) fails the create outright — a sandbox that exists but
        cannot spend what it was created with is the failure this exists to
        kill. Nothing lands in the guest: no env var, no file, no placeholder.
        Read back what is attached with ``sbx.secrets.list()``.

        ``pool``: host pool to place on (e.g. ``"fast"``); omitted = the
        general fleet only, never a dedicated pool. ``pool_fallback``:
        ``"any"`` (default with a pool) falls back to the general fleet when
        the pool has no room; ``"none"`` fails with the no-capacity 503
        instead. The sandbox's ``placedPool`` says where it actually landed.

        ``gpus``: whole GPUs to attach. Only for organizations with GPU access
        (403 ``gpu_not_enabled`` otherwise); not generally available. Such a
        sandbox stops without its memory, and what needs a memory image
        (snapshot, restore, fork, clone) answers 409 ``gpu_unsupported``. One
        with a ``root_volume`` can be forked and cloned: the copy gets its own
        GPUs.

        ``gpu_type``: which model the ``gpus`` are, a name such as ``"h100"`` or
        a PCI id such as ``"10de:2330"``; kept for every later start. Omitted =
        any model.

        ``volumes``: volumes to mount before first boot, keyed by guest mount
        path (max 8). A value is a :class:`Volume`, a
        ``vol.subdir("/users/42").read_only()`` spec, or a volume name or id::

            volumes={"/data": vol, "/ref": other.read_only()}

        ``ttl_seconds``: hard lifetime (60..86400). The sandbox is DELETED, not
        stopped, this long after the create, and billing ends there; the
        response carries the deadline as ``expires_at`` and
        ``update(id, ttl_seconds=...)`` moves it.

        ``type`` is deprecated: the API ignores it, so it is no longer sent and
        passing it emits a DeprecationWarning.
        """
        if type is not None:
            _warn_deprecated(_TYPE_DEPRECATED)
        body: Dict[str, Any] = {}
        if ttl_seconds is not None:
            body["ttl_seconds"] = _check_ttl(ttl_seconds)
        if template is not None:
            body["template"] = template
        if image is not None:
            body["image"] = image.to_image_spec() if isinstance(image, Template) else image
        for k, v in (
            ("region", region), ("runtime", runtime), ("worker", worker), ("name", name), ("cpu", cpu),
            ("pool", pool), ("pool_fallback", pool_fallback),
            ("ram_mb", ram_mb), ("disk_gb", disk_gb), ("gpus", gpus), ("gpu_type", gpu_type),
            ("env", env), ("envVars", env_vars),
            ("ssh_keys", ssh_keys), ("language", language),
            ("parent_id", parent_id),
            ("auto_stop_minutes", auto_stop_minutes),
            ("auto_archive_days", auto_archive_days),
            ("auto_delete_days", auto_delete_days),
            ("auto_resume", auto_resume),
            ("metadata", metadata), ("expose", expose),
            ("allow_internet_access", allow_internet_access),
        ):
            if v is not None:
                body[k] = v
        # Resolve the selector callables into plain JSON. A lambda would
        # serialize to nothing and the caller would get an open sandbox while
        # believing it was locked down, so this is never optional.
        if network is not None:
            body["network"] = serialize_network(network)
        # NOT folded into the kwarg loop above: that loop copies values through
        # verbatim, and an entry here needs to go through the same normalizer
        # PUT /:id/secrets uses (a str passes through, a dict is rebuilt key by
        # key) or a raw dict with a stray field would ride along into the
        # request. Handing this a bare `[]` and forgetting to add it to the
        # loop is exactly the silent-drop this whitelist exists to prevent.
        if secrets is not None:
            body["secrets"] = [_serialize_secret_attach(e) for e in secrets]
        if volumes is not None:
            body["volumes"] = serialize_volume_mounts(volumes)
        return self._post_create(body, wait_for_running, wait_timeout_ms)[0]

    def _post_create(self, body: Dict[str, Any], wait_for_running: bool,
                     wait_timeout_ms: Optional[int],
                     headers: Optional[Dict[str, str]] = None) -> "tuple[Sandbox, dict[str, Any]]":
        """POST /v1/sandboxes with a body already on the wire shape, plus the
        running-wait. Returns the handle and the raw create answer, which
        carries fields the handle does not keep (a runner's ``runner`` block)."""
        query = None
        rpc_timeout = None
        effective_wait = 60_000
        # Passing wait_timeout_ms alone implies waiting (same rule as the TS
        # SDK, where waitTimeoutMs without waitForRunning already waited).
        if wait_for_running or wait_timeout_ms is not None:
            effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            # Keep the connection open slightly beyond the server-side hold.
            rpc_timeout = effective_wait / 1000.0 + 30.0

        started = time.time()
        r = self._c.request("POST", "/v1/sandboxes", json=body, query=query, timeout=rpc_timeout, headers=headers)
        # The handle talks to the control plane that OWNS the sandbox (its
        # region); the client object keeps talking to the global endpoint.
        sbx = Sandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"), name=r.get("name"),
                      host_id=r.get("host_id"), exposed=r.get("exposed") or [])
        if query is not None and r.get("state") != "running":
            sbx._wait_until("running", started + effective_wait / 1000.0, _WAIT_CONTINUE_INTERVAL,
                            poll_past_deadline=False, last=r)
        return sbx, r

    def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}"))

    def connect(self, sandbox_id: str) -> "Sandbox":
        """Fetch an existing sandbox by id and return a hydrated handle
        (name/host_id populated; verifies existence — 404 → NotFoundError)."""
        s = self.get(sandbox_id)
        return Sandbox(self._c._for_origin(s.get("api_url")), s["id"], state=s.get("state"), name=s.get("name"),
                       host_id=s.get("hostId"))

    def from_snapshot(self, snapshot_id: str, *, wait_for_running: bool = False,
                      wait_timeout_ms: Optional[int] = None) -> "Sandbox":
        """A new sandbox from one of your organization's snapshots (POST
        /v1/sandboxes/from-snapshot), on the host that holds it. With durable
        snapshots on for the organization, this also works after the
        snapshot's sandbox was deleted. Waits like create(): with
        ``wait_for_running=True`` (or ``wait_timeout_ms``) it returns only once
        the sandbox is running, or raises."""
        query = None
        rpc_timeout = None
        effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
        if wait_for_running or wait_timeout_ms is not None:
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            rpc_timeout = effective_wait / 1000.0 + 30.0
        started = time.time()
        r = self._c.request("POST", "/v1/sandboxes/from-snapshot", json={"snapshot_id": snapshot_id},
                            query=query, timeout=rpc_timeout)
        sbx = Sandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"))
        if query is not None and r.get("state") != "running":
            sbx._wait_until("running", started + effective_wait / 1000.0, _WAIT_CONTINUE_INTERVAL,
                            poll_past_deadline=False, last=r)
        return sbx

    def list(self, *, limit: int = 50, offset: int = 0,
             state: Optional[str] = None, runtime: Optional[str] = None, worker: Optional[str] = None,
             parent_id: Optional[str] = None,
             roots_only: bool = False) -> dict[str, Any]:
        """List sandboxes (paginated). Returns ``{rows, total, has_more}``.

        ``parent_id`` narrows to that sandbox's direct children;
        ``roots_only=True`` narrows to top-level sandboxes. ``roots_only``
        wins, so passing both cannot produce a contradictory filter.
        """
        return cast("dict[str, Any]", self._c.request("GET", "/v1/sandboxes",
                               query={"paginated": "true", "limit": limit,
                                      "offset": offset, "state": state, "runtime": runtime, "worker": worker,
                                      "parent_id": "none" if roots_only else parent_id}))

    # Annotated with typing.List, not the builtin: `list` is shadowed by the
    # list() method above it in this class body, and lowercase `list[...]` here
    # resolves to that method under mypy (--strict trips on it).
    def children(self, sandbox_id: str) -> List[dict[str, Any]]:
        """The direct children of one sandbox.

        Raises ``NotFoundError`` for a sandbox you do not own, rather than
        returning an empty list.
        """
        return cast("List[dict[str, Any]]",
                    self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}/children"))

    def iter(self, *, state: Optional[str] = None, page_size: int = 100) -> Iterator[dict[str, Any]]:
        """Iterate ALL sandboxes (auto-pagination over list()):

            for s in dn.sandboxes.iter(state="running"): ...
        """
        limit = min(page_size, 200)   # server caps limit at 200
        offset = 0
        while True:
            page = self.list(limit=limit, offset=offset, state=state)
            rows = page.get("rows") or []
            for row in rows:
                yield row
            if not page.get("has_more") or not rows:
                return
            offset += len(rows)

    def delete(self, sandbox_id: str) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}")

    def rename(self, sandbox_id: str, name: Optional[str]) -> dict[str, Any]:
        """Set or clear a sandbox's display label. Pass ``None``/``""`` to clear.
        Raises PlatinumError(409) if another active sandbox uses the name."""
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}", json={"name": name}))

    def update(self, sandbox_id: str, *, name: Optional[str] = None,
               auto_resume: Optional[bool] = None,
               ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """PATCH /v1/sandboxes/:id. Fields left as ``None`` are unchanged.

        ``name`` sets the display label (``""`` clears it; 409 if another
        active sandbox uses it). ``auto_resume=False`` stops an inbound request
        to an exposed port from waking the sandbox while it is stopped; only
        ``start()``/``resume()`` bring it back. ``ttl_seconds`` sets a new hard
        lifetime counted from now (60..86400)."""
        body = _update_body(name, auto_resume, ttl_seconds)
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}", json=body))


def _update_body(name: Optional[str], auto_resume: Optional[bool],
                 ttl_seconds: Optional[int]) -> Dict[str, Any]:
    body: Dict[str, Any] = {}
    if name is not None:
        body["name"] = name
    if auto_resume is not None:
        body["auto_resume"] = auto_resume
    if ttl_seconds is not None:
        body["ttl_seconds"] = _check_ttl(ttl_seconds)
    if not body:
        raise ValueError("update() needs at least one field")
    return body


# ── Runners as compute ────────────────────────────────────────────────────────
# A runner VM is an ordinary sandbox the API sizes, images and places for CI
# work (POST /v1/sandboxes {runner: {...}}). Exec, processes and the terminal
# are the sandbox ones. Named caches: each (org, tag) is a volume; a runner
# mounts its own fork at ``path``, and ``runners.finish(id, success=True)``
# promotes the forks to the next cache version (last writer wins) while
# ``success=False`` — or an expiry, or a delete without finish — discards them.

#: The runner sizes the API accepts.
RUNNER_SIZES = ("2vcpu", "4vcpu", "8vcpu", "16vcpu", "32vcpu")
#: The runner images the API accepts; ``ubuntu-2404`` when omitted.
RUNNER_IMAGES = ("ubuntu-2404", "ubuntu-2204")
#: Hard lifetime bounds for any sandbox, in seconds (``ttl_seconds``).
TTL_MIN_SECONDS = 60
TTL_MAX_SECONDS = 86_400
_TTL_MIN_SECONDS = TTL_MIN_SECONDS
_TTL_MAX_SECONDS = TTL_MAX_SECONDS
#: A cache tag the API accepts: 1-63 of ``[A-Za-z0-9._-]``, starting with a
#: letter or digit (the API's CACHE_TAG_RE, runners/apiCaches.ts).
CACHE_TAG_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")
#: Named caches one runner may mount.
MAX_CACHES_PER_RUNNER = 8
#: Largest ``size_gb`` a cache mount may ask for.
CACHE_SIZE_GB_MAX = 1000
#: What a finish does with each cache copy (its ``outcome``): ``promoting``
#: becomes the cache's next version once the VM's mount has saved, unless a
#: later finish already won; ``discarding`` is dropped, and ``reason`` says why.
RUNNER_FINISH_OUTCOMES = ("promoting", "discarding")
#: The finish call stops writers and promotes volumes; give it room.
_RUNNER_FINISH_TIMEOUT = 300.0


def _check_ttl(ttl: Any, field: str = "ttl_seconds") -> int:
    """A ``ttl_seconds`` before it is sent: whole seconds in 60..86400."""
    if isinstance(ttl, bool) or not isinstance(ttl, int) or not (_TTL_MIN_SECONDS <= ttl <= _TTL_MAX_SECONDS):
        raise ValueError(f"{field} must be a whole number of seconds from {_TTL_MIN_SECONDS} to {_TTL_MAX_SECONDS}")
    return ttl


def _check_cache_tag(tag: Any, field: str = "cache tag") -> str:
    """A cache tag the API can hold (:data:`CACHE_TAG_PATTERN`)."""
    if not isinstance(tag, str) or not CACHE_TAG_PATTERN.fullmatch(tag):
        raise ValueError(f"{field}: a cache tag is 1-63 of A-Z a-z 0-9 . _ -, starting with a letter or digit")
    return tag


def _idempotency_headers(key: Optional[str]) -> Optional[Dict[str, str]]:
    """The ``Idempotency-Key`` header, or None without a key. Checked as the
    API reads it: trimmed, then 8-255 characters."""
    if key is None:
        return None
    k = key.strip() if isinstance(key, str) else ""
    if not (8 <= len(k) <= 255):
        raise ValueError("idempotency_key must be 8-255 characters (outer whitespace not counted)")
    return {"idempotency-key": k}


def _finish_verdict(e: "PlatinumError") -> Optional[Dict[str, Any]]:
    """A finish whose delete failed (502 ``delete_failed``) still recorded its
    verdict on the caches: that answer, or None for any other error."""
    b = e.body
    if e.status == 502 and isinstance(b, dict) and b.get("code") == "delete_failed" and isinstance(b.get("caches"), list):
        return b
    return None


def _runner_create_body(size: str, image: Optional[str], caches: Optional[List[Dict[str, Any]]],
                        ttl_seconds: Optional[int], extra: Dict[str, Any]) -> Dict[str, Any]:
    """The POST /v1/sandboxes body of a runner create, rebuilt field by field
    so a misspelt key is an error here rather than silently dropped."""
    if size not in RUNNER_SIZES:
        raise ValueError(f"size must be one of {', '.join(RUNNER_SIZES)}")
    if image is not None and image not in RUNNER_IMAGES:
        raise ValueError(f"image must be one of {', '.join(RUNNER_IMAGES)}")
    runner: Dict[str, Any] = {"size": size}
    if image is not None:
        runner["image"] = image
    if caches is not None:
        if len(caches) > MAX_CACHES_PER_RUNNER:
            raise ValueError(f"a runner mounts at most {MAX_CACHES_PER_RUNNER} caches")
        out = []
        seen: Set[str] = set()
        seen_tags: Set[str] = set()
        for i, c in enumerate(caches):
            if (not isinstance(c, dict) or not isinstance(c.get("tag"), str) or not c["tag"]
                    or not isinstance(c.get("path"), str) or not c["path"].startswith("/")):
                raise ValueError(f"caches[{i}] needs a tag and an absolute path")
            _check_cache_tag(c["tag"], f"caches[{i}].tag")
            if c["tag"] in seen_tags:
                raise ValueError(f"caches[{i}]: tag {c['tag']} is named twice")
            seen_tags.add(c["tag"])
            if c["path"] in seen:
                raise ValueError(f"caches[{i}]: {c['path']} is mounted twice")
            seen.add(c["path"])
            entry: Dict[str, Any] = {"tag": c["tag"], "path": c["path"]}
            if c.get("size_gb") is not None:
                sg = c["size_gb"]
                if isinstance(sg, bool) or not isinstance(sg, int) or not (1 <= sg <= CACHE_SIZE_GB_MAX):
                    raise ValueError(f"caches[{i}].size_gb must be a whole number from 1 to {CACHE_SIZE_GB_MAX}")
                entry["size_gb"] = sg
            out.append(entry)
        runner["caches"] = out
    if ttl_seconds is not None:
        runner["ttl_seconds"] = _check_ttl(ttl_seconds)
    body: Dict[str, Any] = {"runner": runner}
    for k, v in extra.items():
        if v is not None:
            body[k] = v
    return body


def _runner_info(r: Dict[str, Any], size: str, image: Optional[str]) -> Tuple[Optional[str], Dict[str, Any]]:
    """(expires_at, the runner block) from a runner create's answer."""
    info: Dict[str, Any] = r["runner"] if isinstance(r.get("runner"), dict) else {}
    expires_at = r["expires_at"] if isinstance(r.get("expires_at"), str) else info.get("expires_at")
    return expires_at, {
        "size": info.get("size", size),
        "image": info.get("image", image or "ubuntu-2404"),
        "expires_at": info.get("expires_at", expires_at),
        "caches": info["caches"] if isinstance(info.get("caches"), list) else [],
    }


def _to_runner_caches(raw: Any) -> List[Dict[str, Any]]:
    """GET /v1/runners/caches, whether it arrives bare or as ``{caches}``."""
    rows = raw if isinstance(raw, list) else ((raw.get("caches") if isinstance(raw, dict) else None) or [])
    out = []
    for r in rows:
        if not isinstance(r, dict):
            continue
        # The API sends used_bytes and last_used_at (api/runnerCaches.ts); size / last_used are the SDK's names.
        size = next((r.get(k) for k in ("size", "used_bytes", "size_bytes")
                     if isinstance(r.get(k), int) and not isinstance(r.get(k), bool)), None)
        last_used = next((r.get(k) for k in ("last_used", "last_used_at") if isinstance(r.get(k), str)), None)
        out.append({**r, "tag": str(r.get("tag") or ""), "size": size,
                    "last_used": last_used,
                    "versions": r.get("versions") if isinstance(r.get("versions"), int) else None})
    return out


def _cache_tag_segment(tag: Any) -> str:
    """A cache tag as one URL segment. A tag outside the API's rule is refused
    here: the API would answer it 404 "cache not found", which reads as if the
    cache were gone."""
    return _url_quote(_check_cache_tag(tag), safe="")


def _finish_body(success: Any) -> Dict[str, Any]:
    if not isinstance(success, bool):
        raise ValueError("runners.finish needs success=True or success=False")
    return {"success": success}


def _oidc_body(token: Any, org_id: Optional[str] = None) -> Dict[str, Any]:
    if not isinstance(token, str) or not token.strip():
        raise ValueError("oidc_exchange needs the OIDC token (a JWT)")
    body: Dict[str, Any] = {"token": token.strip()}
    if org_id is not None:
        if not isinstance(org_id, str) or not org_id.strip():
            raise ValueError("org_id must be a non-empty string")
        body["org_id"] = org_id.strip()
    return body


class Runner:
    """``runners.create()``'s answer: the runner's ``id`` and ``expires_at``,
    the ``runner`` block of the create response (size, image, expires_at, and
    caches with their volume and fork ids; a cache's ``volume_id`` is None on
    first use), ``replayed`` (True when the API answered an earlier create
    with the same ``idempotency_key``: no second VM was made), and a
    ``sandbox`` handle to run commands with (``runner.sandbox.process.start(...)``,
    ``.exec``, ``.sh``)."""

    def __init__(self, id: str, state: Optional[str], expires_at: Optional[str],
                 runner: Dict[str, Any], sandbox: Any, replayed: bool = False):
        self.id = id
        self.state = state
        self.expires_at = expires_at
        self.runner = runner
        self.replayed = replayed
        self.sandbox = sandbox

    def __repr__(self) -> str:
        return (f"Runner(id={self.id!r}, size={self.runner.get('size')!r}, "
                f"state={self.state!r}, expires_at={self.expires_at!r})")


class _RunnerCaches:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> List[Dict[str, Any]]:
        """GET /v1/runners/caches — tag, size, last_used and versions of each."""
        return _to_runner_caches(self._c.request("GET", "/v1/runners/caches"))

    def delete(self, tag: str) -> None:
        """DELETE /v1/runners/caches/:tag — the cache and every version of it."""
        self._c.request("DELETE", f"/v1/runners/caches/{_cache_tag_segment(tag)}")


class _Runners:
    def __init__(self, client: "Platinum"):
        self._c = client
        self.caches = _RunnerCaches(client)

    def create(self, *, size: str,
               image: Optional[str] = None,
               caches: Optional[List[Dict[str, Any]]] = None,
               ttl_seconds: Optional[int] = None,
               name: Optional[str] = None,
               region: Optional[str] = None,
               env: Optional[Dict[str, str]] = None,
               ssh_keys: Optional[List[str]] = None,
               metadata: Optional[Dict[str, Any]] = None,
               wait_for_running: bool = False,
               wait_timeout_ms: Optional[int] = None,
               idempotency_key: Optional[str] = None) -> Runner:
        """POST /v1/sandboxes ``{runner: {size, image?, caches?, ttl_seconds?}}``.

        ``size``: one of :data:`RUNNER_SIZES`. ``image``: one of
        :data:`RUNNER_IMAGES` (default ``ubuntu-2404``). ``caches``:
        ``[{"tag": "npm", "path": "/root/.npm", "size_gb": 20}]`` — each mounts
        this VM's own fork of the org's cache ``tag`` (at most
        :data:`MAX_CACHES_PER_RUNNER`; a tag matches :data:`CACHE_TAG_PATTERN`).
        ``ttl_seconds``: hard lifetime (default 3600, max 86400).
        ``wait_for_running`` / ``wait_timeout_ms`` as for ``sandboxes.create``.
        ``idempotency_key`` (8-255 characters) is sent as ``Idempotency-Key``:
        a create resent with the same key and arguments (a CI step retried
        after a lost answer) gets the first create's runner back, with
        ``replayed`` True, instead of a second VM."""
        body = _runner_create_body(size, image, caches, ttl_seconds,
                                   {"name": name, "region": region, "env": env,
                                    "ssh_keys": ssh_keys, "metadata": metadata})
        headers = _idempotency_headers(idempotency_key)
        sbx, r = self._c.sandboxes._post_create(body, wait_for_running, wait_timeout_ms, headers)
        expires_at, info = _runner_info(r, size, image)
        return Runner(r["id"], r.get("state"), expires_at, info, sbx, replayed=r.get("replayed") is True)

    def finish(self, runner_id: str, *, success: bool) -> Dict[str, Any]:
        """POST /v1/sandboxes/:id/runner/finish — stops the VM's writers,
        promotes its cache forks to the next version when ``success`` (last
        writer wins) or discards them, then deletes the VM.

        Read each cache's ``outcome`` (:data:`RUNNER_FINISH_OUTCOMES`): a
        ``success=True`` finish still discards a fork that did not stop
        cleanly, with a ``reason``. When only the delete failed (502
        ``delete_failed``) this returns the answer, ``deleted`` False, instead
        of raising: the verdict is recorded and a second finish would not
        report it again; the VM's ttl still deletes it."""
        try:
            return cast("Dict[str, Any]", self._c.request(
                "POST", f"/v1/sandboxes/{_resource_id_segment(runner_id, 'runner id')}/runner/finish",
                json=_finish_body(success), timeout=max(self._c._timeout, _RUNNER_FINISH_TIMEOUT)))
        except PlatinumError as e:
            verdict = _finish_verdict(e)
            if verdict is None:
                raise
            return verdict

    def delete(self, runner_id: str) -> None:
        """DELETE /v1/sandboxes/:id — without a finish, which discards its cache forks."""
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(runner_id, 'runner id')}")


class _Auth:
    def __init__(self, client: "Platinum"):
        self._c = client

    def oidc_exchange(self, token: str, *, org_id: Optional[str] = None) -> Dict[str, Any]:
        """POST /v1/auth/oidc/exchange — trade a CI job's OIDC token (GitHub
        Actions, GitLab, Buildkite) for a short-lived API key scoped by the
        organization's matching trust: ``{api_key, key_id, expires_at, org_id,
        scopes, trust_id}``. ``org_id`` picks the organization when the token
        matches trusts of more than one (409 ``ambiguous_org`` otherwise).
        Sent without this client's key; use :meth:`Platinum.from_oidc` when
        there is no key to build a client with."""
        return cast("Dict[str, Any]", self._c._call(
            self._c._retries, "POST", "/v1/auth/oidc/exchange", json=_oidc_body(token, org_id), anonymous=True))


class _Templates:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/templates"))

    def get(self, template_id: str) -> dict[str, Any]:
        """GET /v1/templates/:id — one template incl. state/build fields
        (build internals are stripped unless you own it)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}"))

    def delete(self, template_id: str) -> None:
        """DELETE /v1/templates/:id — refuses while a build is in flight or a
        live sandbox still uses the template (409)."""
        self._c.request("DELETE", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}")


class _Webhooks:
    """Org webhooks — lifecycle events POSTed to your endpoint, HMAC-signed
    (``x-pt-signature: sha256=<hex>`` over the JSON body)."""

    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, url: str, secret: Optional[str] = None,
               events: Optional[List[str]] = None) -> dict[str, Any]:
        """POST /v1/webhooks — subscribe a URL. ``events`` defaults to ['*'];
        ``secret`` is generated when omitted and returned ONCE."""
        return cast("dict[str, Any]", self._c.request("POST", "/v1/webhooks",
                               json=_compact({"url": url, "secret": secret, "events": events})))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request(
            "GET", "/v1/webhooks", query={"limit": limit, "offset": offset}))

    def update(self, webhook_id: str, enabled: Optional[bool] = None,
               url: Optional[str] = None, events: Optional[List[str]] = None) -> dict[str, Any]:
        """PATCH /v1/webhooks/:id — pause/resume (enabled), change url or events."""
        return cast("dict[str, Any]", self._c.request("PATCH", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}",
                               json=_compact({"enabled": enabled, "url": url, "events": events})))

    def delete(self, webhook_id: str) -> None:
        self._c.request("DELETE", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}")

    def test(self, webhook_id: str) -> dict[str, Any]:
        """POST /v1/webhooks/:id/test — synthetic ping through the real
        delivery path. Poll deliveries() for the result."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/test", json={}))

    def deliveries(self, webhook_id: str, status: Optional[str] = None,
                   limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries",
                               query={"status": status, "limit": limit, "offset": offset}))

    def retry_delivery(self, webhook_id: str, delivery_id: str) -> dict[str, Any]:
        """POST — retry a failed/dead-lettered delivery now, fresh attempt budget."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries/{_resource_id_segment(delivery_id, 'delivery id')}/retry", json={}))


# ───────────────────────── org secrets ─────────────────────────
#
# A secret is an org-scoped credential the sandbox NEVER holds. There is no
# env var, no file and no placeholder inside the guest. The host's egress proxy
# writes the value into the request headers named in ``headers``, on HTTPS
# only, for the exact hostnames in ``allow``, on its way out.
#
# Two things the shapes below cannot express, so read them here:
#   * ``allow`` IS the security boundary. A sandbox can spend the credential
#     against any host on that list without limit. A host it can write to and
#     read back from is equivalent to publishing the credential.
#   * The value is never returned by any endpoint at any scope. Nothing in
#     this module can hand it back — see ``_to_secret``.


def _check_allow(allow: List[str]) -> List[str]:
    """Refuse a wildcard before it reaches the wire.

    The API refuses it too; doing it here means the error names the real
    problem at the call site. A wildcard hands the holder every subdomain,
    including ones an attacker can register or write to, which collapses the
    boundary the allowlist exists to draw.
    """
    if not isinstance(allow, (list, tuple)) or len(allow) == 0:
        raise PlatinumError(0, None, "secrets: allow must name at least one exact hostname",
                            "invalid_allow")
    for entry in allow:
        if isinstance(entry, str) and "*" in entry:
            raise PlatinumError(
                0, None,
                f"secrets: wildcard allow entry {entry!r} is not permitted — list exact hostnames",
                "wildcard_allow_forbidden")
    return list(allow)


def _resource_id_segment(value: str, label: str = "resource id") -> str:
    """Validate an opaque API id before placing it in one URL segment."""
    resource_id = str(value or "")
    if not 1 <= len(resource_id) <= 128 or re.fullmatch(r"[A-Za-z0-9_-]+", resource_id) is None:
        raise ValidationError(
            0, {"field": label},
            f"{label} must be 1-128 characters using only letters, numbers, underscore, or hyphen",
            "invalid_resource_id")
    return resource_id


def _file_name_segment(name: str) -> str:
    """A browser file's name (one name: no slash, no leading dot, no control character, at most
    255 bytes), percent-encoded into one URL segment. Refused here before any request."""
    from urllib.parse import quote
    value = str(name or "")
    if (not value or value[0] == "." or "/" in value or len(value.encode()) > 255
            or any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value)):
        raise ValidationError(0, {"field": "name"},
                              "a file name is one name of at most 255 bytes, without a slash, a leading dot or a control character",
                              "invalid_file_name")
    return quote(value, safe="")


def _port_segment(value: Any) -> str:
    """Validate a numeric TCP port before using it as a URL path segment."""
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 65535:
        raise ValidationError(0, {"field": "port"},
                              "port must be an integer from 1 through 65535", "invalid_port")
    return str(value)


def _secret_path(secret_id: str) -> str:
    """Encode an id into one path segment. A malformed id then 404s instead of
    reaching a different route — and the scope gate refuses ``%`` outright, so
    a smuggled path can never be graded as a weaker scope than it deserves."""
    from urllib.parse import quote
    value = str(secret_id or "")
    if value in (".", ".."):
        raise ValidationError(0, {"field": "secret id"},
                              "secret id cannot be a dot path segment", "invalid_resource_id")
    return quote(value, safe="")


def _serialize_secret_attach(entry: Any) -> Any:
    """Normalize one ``secrets:`` entry into the wire shape both
    ``sandboxes.create(secrets=...)`` and ``sbx.secrets.set(...)`` send —
    mirrors the TS SDK's ``serializeSecretAttach``.

    A string passes straight through (the API reads it as a secret id or a
    name); a dict is rebuilt key by key so a stray field cannot ride along
    into the request. ``secret_id``/``name`` are accepted as aliases for
    ``secret`` — cheap to allow here since the API itself accepts all three.
    """
    if isinstance(entry, str):
        return entry
    e = entry if isinstance(entry, dict) else {}
    secret = e.get("secret")
    if secret is None:
        secret = e.get("secret_id")
    if secret is None:
        secret = e.get("name")
    out: Dict[str, Any] = {"secret": secret}
    if "alias" in e:
        out["alias"] = e["alias"]
    # Placeholder mode: the env var the guest reads the placeholder from. The
    # same field as ``alias`` on the server, spelled for what it is.
    if "env" in e:
        out["env"] = e["env"]
    if "header" in e:
        out["header"] = e["header"]
    return out


# Explicit projections, mirroring the API's own rule: a raw response body is
# never handed back to the caller. If a future server (or a proxy in the
# middle) ever put a `value` in a secrets response, it would stop here rather
# than land in a caller's log line. The cost is that a genuinely new metadata
# field needs an SDK bump to become visible.
def _str(v: Any) -> str:
    return v if isinstance(v, str) else ""


def _str_or_none(v: Any) -> Optional[str]:
    return v if isinstance(v, str) else None


def _str_list(v: Any) -> List[str]:
    return [x for x in v if isinstance(x, str)] if isinstance(v, list) else []


def _to_secret(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    return {
        "id": _str(r.get("id")),
        "name": _str(r.get("name")),
        "description": _str_or_none(r.get("description")),
        "current_gen": r.get("current_gen") if isinstance(r.get("current_gen"), int) else 0,
        "allow": _str_list(r.get("allow")),
        "headers": _str_list(r.get("headers")),
        "on_echo": "redact" if r.get("on_echo") == "redact" else "block",
        "mode": "placeholder" if r.get("mode") == "placeholder" else "header",
        "created_at": _str_or_none(r.get("created_at")),
        "created_by": _str_or_none(r.get("created_by")),
        "last_used_at": _str_or_none(r.get("last_used_at")),
    }


def _to_binding(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    # `alias` and `env_name` are one field with two spellings and the API
    # returns both. Each falls back to the other so this stays right against a
    # control plane that only sends one of them (mirrors the TS toBinding()).
    alias = _str(r.get("alias")) or _str(r.get("env_name"))
    out = {
        "id": _str(r.get("id")),
        "sandbox_id": _str(r.get("sandbox_id")),
        "secret_id": _str(r.get("secret_id")),
        "alias": alias,
        "env_name": alias,
        "header": _str_or_none(r.get("header")),
        "created_at": _str_or_none(r.get("created_at")),
        "revoked_at": _str_or_none(r.get("revoked_at")),
    }
    # Carried through, not dropped: an unbind's ``warning`` is the ONLY signal
    # that the datapath was left failing closed. Absent on a clean call, so the
    # key stays off the dict rather than becoming an empty string nobody checks.
    warning = r.get("warning")
    if isinstance(warning, str) and warning:
        out["warning"] = warning
    return out


def _to_attached_secret(raw: Any) -> dict[str, Any]:
    """One entry of ``SandboxSecrets.secrets`` — mirrors the TS
    ``toAttachedSecret``. No value, no placeholder, ever: not on this dict,
    not on the wire it came from."""
    r = raw if isinstance(raw, dict) else {}
    alias = _str(r.get("alias")) or _str(r.get("env_name"))
    state = r.get("state") if r.get("state") in ("armed", "arming") else "unavailable"
    on_echo = r.get("on_echo")
    out = {
        "binding_id": _str(r.get("binding_id")),
        "secret_id": _str(r.get("secret_id")),
        "secret_name": _str_or_none(r.get("secret_name")),
        "alias": alias,
        "env_name": alias,
        "hosts": _str_list(r.get("hosts")),
        "header": _str_or_none(r.get("header")),
        "mode": "placeholder" if r.get("mode") == "placeholder" else "header",
        "on_echo": on_echo if on_echo in ("redact", "block") else None,
        "gen": r.get("gen") if isinstance(r.get("gen"), int) else None,
        "state": state,
    }
    # Placeholder mode only: the env var holding the placeholder, and the
    # headers it may be swapped in. Never the placeholder itself.
    env = r.get("env")
    if isinstance(env, str) and env:
        out["env"] = env
    if isinstance(r.get("headers"), list):
        out["headers"] = _str_list(r.get("headers"))
    return out


def _to_sandbox_secrets(raw: Any) -> dict[str, Any]:
    """GET/PUT/DELETE ``/v1/sandboxes/:id/secrets`` — mirrors the TS
    ``toSandboxSecrets``. Same explicit-projection rule as ``_to_secret``:
    nothing the caller did not ask for reaches it, and a genuinely new field
    needs an SDK bump to become visible.
    """
    r = raw if isinstance(raw, dict) else {}
    eg_raw = r.get("implied_egress")
    eg: Dict[str, Any] = eg_raw if isinstance(eg_raw, dict) else {}
    rules_raw = eg.get("rules")
    rules: Dict[str, List[str]] = {}
    if isinstance(rules_raw, dict):
        for host, names in rules_raw.items():
            rules[host] = _str_list(names)
    secrets_raw = r.get("secrets")
    items = [_to_attached_secret(x) for x in secrets_raw] if isinstance(secrets_raw, list) else []
    state = r.get("state") if r.get("state") in ("armed", "arming") else "unavailable"
    out: Dict[str, Any] = {
        "sandbox_id": _str(r.get("sandbox_id")),
        "epoch": r.get("epoch") if isinstance(r.get("epoch"), int) else 0,
        "leased_epoch": r.get("leased_epoch") if isinstance(r.get("leased_epoch"), int) else 0,
        "state": state,
        "implied_egress": {
            "domains": _str_list(eg.get("domains")),
            "rules": rules,
            "proxy": eg.get("proxy") is True,
        },
        "secrets": items,
    }
    # `policy_blocked` and `warning` are carried through only when present —
    # same reasoning as the binding's `warning`: an absent key IS the clean
    # answer, and padding it to `[]`/`""` would make a caller start checking a
    # falsy value instead of a missing key.
    policy_blocked = r.get("policy_blocked")
    if isinstance(policy_blocked, list) and policy_blocked:
        out["policy_blocked"] = _str_list(policy_blocked)
    warning = r.get("warning")
    if isinstance(warning, str) and warning:
        out["warning"] = warning
    return out


def _to_secret_page(raw: Any) -> dict[str, Any]:
    r = raw if isinstance(raw, dict) else {}
    # `items`/`total`/`cursor` is what the API answers and what the spec
    # documents. `rows`/`next_cursor` is accepted as a legacy alias so an older
    # control plane (or a rename on either side) is not an outage.
    rows = r.get("items") if isinstance(r.get("items"), list) else r.get("rows")
    cursor = r.get("cursor") if r.get("cursor") is not None else r.get("next_cursor")
    return {
        "items": [_to_secret(x) for x in rows] if isinstance(rows, list) else [],
        "total": r.get("total") if isinstance(r.get("total"), int) else None,
        "cursor": cursor if isinstance(cursor, str) and cursor != "" else None,
    }


class _Secrets:
    """Org secrets — a credential the sandbox can spend but never holds.

    The value goes in once and is never returned by any call at any scope.
    The host's egress proxy writes it into the headers named in ``headers``,
    over HTTPS only, for the exact hostnames in ``allow``. Plain HTTP is
    refused, not passed through unarmed.

        s = dn.secrets.create("search-api", os.environ["SEARCH_API_KEY"],
                              allow=["api.example.com"], headers=["authorization"])
        dn.secrets.bind(sandbox_id=sbx.id, secret=s["name"], env_name="SEARCH_API")

    ``allow`` IS the security boundary: a sandbox can spend the credential
    against any host on that list, so only list hosts that consume it.

    Scopes: ``secrets:read`` on the reads, ``secrets:write`` on create/rotate/
    delete, ``secrets:use`` on bind/unbind. Editing ``allow``/``headers``/
    ``on_echo`` needs write AND use — widening an allowlist is disclosure.
    """

    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, name: str, value: str, *, allow: List[str],
               headers: Optional[List[str]] = None,
               description: Optional[str] = None,
               on_echo: Optional[str] = None,
               mode: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/secrets — store a credential. Returns metadata, never the value.

        ``allow`` is EXACT hostnames (no wildcards). ``mode`` is ``"header"``
        (the default: the proxy writes the value into one of ``headers``, which
        is required) or ``"placeholder"`` (the sandbox env holds ``pt_secret_…``
        under the binding's name and the proxy swaps it inside the header the
        client put it in; ``headers`` defaults to ``["authorization",
        "x-api-key"]``). In placeholder mode store the bare credential — the
        client writes the scheme.
        """
        body: Dict[str, Any] = {"name": name, "value": value,
                                "allow": _check_allow(allow)}
        if headers is not None:
            body["headers"] = headers
        if description is not None:
            body["description"] = description
        if on_echo is not None:
            body["on_echo"] = on_echo
        if mode is not None:
            body["mode"] = mode
        return _to_secret(self._c.request("POST", "/v1/secrets", json=body))

    def list(self, *, limit: Optional[int] = None,
             cursor: Optional[str] = None) -> dict[str, Any]:
        """GET /v1/secrets — one cursor page ``{items, total, cursor}``. Pass the
        returned ``cursor`` back for the next page; ``None`` is the last page."""
        return _to_secret_page(self._c.request("GET", "/v1/secrets",
                                               query={"limit": limit, "cursor": cursor}))

    def get(self, secret_id: str) -> dict[str, Any]:
        """GET /v1/secrets/:id — metadata plus this secret's live bindings."""
        raw = self._c.request("GET", f"/v1/secrets/{_secret_path(secret_id)}")
        out = _to_secret(raw)
        bindings = (raw or {}).get("bindings") if isinstance(raw, dict) else None
        out["bindings"] = [_to_binding(b) for b in bindings] if isinstance(bindings, list) else []
        return out

    def update(self, secret_id: str, *, name: Optional[str] = None,
               description: Optional[str] = None,
               allow: Optional[List[str]] = None, headers: Optional[List[str]] = None,
               on_echo: Optional[str] = None) -> dict[str, Any]:
        """PATCH /v1/secrets/:id — rename, edit the description, or change the
        routing decision.

        ``name``/``description`` are plain metadata. Editing ``allow``/
        ``headers``/``on_echo`` reseals the value at a new generation and needs
        ``secrets:use`` on top of ``secrets:write``.
        """
        body: Dict[str, Any] = {}
        if name is not None:
            body["name"] = name
        if description is not None:
            body["description"] = description
        if allow is not None:
            body["allow"] = _check_allow(allow)
        if headers is not None:
            body["headers"] = headers
        if on_echo is not None:
            body["on_echo"] = on_echo
        return _to_secret(self._c.request("PATCH", f"/v1/secrets/{_secret_path(secret_id)}", json=body))

    def rotate(self, secret_id: str, value: str) -> dict[str, Any]:
        """POST /v1/secrets/:id/versions — store a new value at gen+1. Bindings
        and their placeholders are untouched, so every bound sandbox picks the
        new value up without being recreated."""
        return _to_secret(self._c.request(
            "POST", f"/v1/secrets/{_secret_path(secret_id)}/versions", json={"value": value}))

    def delete(self, secret_id: str) -> dict[str, Any]:
        """DELETE /v1/secrets/:id — revoke every binding and erase the ciphertext."""
        r = self._c.request("DELETE", f"/v1/secrets/{_secret_path(secret_id)}")
        r = r if isinstance(r, dict) else {}
        return {"id": _str(r.get("id")) or secret_id, "name": _str(r.get("name")),
                "deleted": r.get("deleted") is not False,
                "value_erased": r.get("value_erased") is True}

    def bind(self, sandbox_id: str, secret: str, env_name: Optional[str] = None, *,
             alias: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/secrets/bindings — let one sandbox spend one secret.
        ``secret`` is the secret's id or its name. Needs ``secrets:use``.

        Give exactly one of ``env_name`` (positional, the original spelling)
        or ``alias`` (keyword) — they are the same field. BOTH spellings are
        sent on the wire, always equal, so this one body is understood by a
        control plane that knows ``alias`` and by one that only knows
        ``env_name``.
        """
        if alias is not None and env_name is not None and alias != env_name:
            # Two spellings that DISAGREE is a mistake with two intentions in
            # it, and honoring one silently attaches the credential under a
            # key the caller will then fail to find. Refused the same way the
            # API refuses it.
            raise PlatinumError(
                0, None,
                "secrets.bind: alias and env_name are the same field and were given different "
                "values — send one of them", "alias_conflict")
        resolved = alias if alias is not None else env_name
        if resolved is None or resolved == "":
            raise PlatinumError(
                0, None,
                'secrets.bind: give an alias — the key this binding is addressed by (e.g. alias="search-api")',
                "alias_required")
        return _to_binding(self._c.request("POST", "/v1/secrets/bindings", json={
            "sandbox_id": sandbox_id, "secret": secret, "alias": resolved, "env_name": resolved}))

    def unbind(self, binding_id: str) -> dict[str, Any]:
        """DELETE /v1/secrets/bindings/:id — revoke one binding. The host
        zeroizes the credential on its next lease.

        CHECK ``["warning"]`` ON THE RESULT. It is present when the revoke
        landed but the host rejected the re-pushed egress policy: the sandbox's
        requests to the allowed hostname then fail closed until the policy is
        re-applied. A binding dict carrying ``warning`` was NOT a clean unbind.
        """
        return _to_binding(self._c.request(
            "DELETE", f"/v1/secrets/bindings/{_secret_path(binding_id)}"))


class _BrowserRecordings:
    """Session recordings of a browser created with ``record=True``: each running period as an
    H.264 MP4 of the tab the agent was on."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self, browser_id: str, limit: Optional[int] = None, before: Optional[str] = None) -> dict[str, Any]:
        """``{rows, has_more}``, newest first. ``before`` (a ``started_at``) pages back."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings", query={"limit": limit, "before": before}))

    def get(self, browser_id: str, recording_id: str) -> dict[str, Any]:
        """One recording, with ``url``: the MP4, playable without a credential until
        ``url_expires_at`` (byte ranges are served). ``None`` until anything of it is stored."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings/{_resource_id_segment(recording_id, 'recording id')}"))

    def delete(self, browser_id: str, recording_id: str) -> dict[str, Any]:
        """Erases it now: its key, then its stored chunks."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings/{_resource_id_segment(recording_id, 'recording id')}"))


class _BrowserHandoff:
    """A person takes the browser for a while (2FA, a CAPTCHA), then hands it back.
    While a handoff is active, connections made with the browser's CDP URL (the agent's) lose
    what would race the person: ``block="input"`` (default) refuses Input, navigation,
    tab and dialog commands; ``block="all"`` refuses everything but what keeps the
    browser responsive. Each refusal is a CDP error naming the handoff."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def start(self, browser_id: str, instructions: Optional[str] = None,
              timeout_seconds: Optional[int] = None, block: Optional[str] = None) -> dict[str, Any]:
        """A control link for the person (``url``, ``cdp_url``) and the ``handoff``.
        One at a time: a second answers 409 ``handoff_active``. It ends by
        ``complete``, by the person's Done on the page, or after ``timeout_seconds``."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/handoff",
            json=_compact({"instructions": instructions, "timeout_seconds": timeout_seconds, "block": block})))

    def get(self, browser_id: str) -> dict[str, Any]:
        """``{"handoff": ...}`` from the browser (``GET /v1/browsers/{id}``): the active handoff,
        or the last to end; ``None`` when none."""
        b = cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}"))
        return {"handoff": b.get("handoff")}

    def complete(self, browser_id: str, result: Optional[str] = None,
                 note: Optional[str] = None) -> dict[str, Any]:
        """Ends the active handoff (``result`` ``"done"`` or ``"failed"``) and lets the agent go.
        409 ``no_active_handoff`` when none is active."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/handoff/complete",
            json=_compact({"result": result, "note": note})))


class _BrowserDownloads:
    """What the browser's pages downloaded. The browser sets this up itself: every file a page
    downloads (a link, a form, script), whichever CDP client drives it, lands in its downloads
    directory and stays there through pause and resume until deleted. At most 256 MiB a file,
    and 1 GiB and 1000 files in all, are kept."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self, browser_id: str) -> dict[str, Any]:
        """``{downloads: [{name, size, mime, created_at, sha256}], running: [{name, received_bytes,
        total_bytes, started_at}], total_bytes, max_file_bytes, max_total_bytes, max_files, truncated}``,
        newest first. A running download counts toward the caps; one without progress for 3 minutes is
        cancelled, and ``delete`` of its name cancels it. Needs a running browser and
        ``browsers:write`` (a site picks the names). A browser started from a sealed profile with
        full CDP refuses it (403 ``profile_sealed``)."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads"))

    def read(self, browser_id: str, name: str, timeout: Optional[float] = None) -> bytes:
        """One download's bytes, whole. Needs ``browsers:write`` (a file's bytes are page content)."""
        return cast("bytes", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads/{_file_name_segment(name)}",
            raw=True, timeout=timeout))

    def delete(self, browser_id: str, name: str) -> dict[str, Any]:
        """``{"name", "deleted": True}``; with no file of that name, the running downloads of that name
        are cancelled: ``{"name", "cancelled": n}``."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads/{_file_name_segment(name)}"))


class _BrowserUploads:
    """Files put into the browser for a page to upload. ``create`` answers with ``path``, the
    file's place in the browser: put it on a file input with ``browsers.set_file_input`` (or
    CDP ``DOM.setFileInputFiles``, Puppeteer's ``uploadFile(path)``). At most 100 MiB a file
    and 1 GiB in all."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, browser_id: str, name: str, body: _Bytes, timeout: Optional[float] = None) -> dict[str, Any]:
        """``{name, path, size, sha256, mime, created_at}``. A file of the same name is replaced.
        ``name`` is one file name: no slash, no leading dot."""
        _file_name_segment(name)  # a name the server refuses is refused here, before the bytes are sent
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads",
            query={"name": name}, content=body, headers={"content-type": "application/octet-stream"}, timeout=timeout))

    def list(self, browser_id: str) -> dict[str, Any]:
        """``{uploads: [{name, path, size, mime, created_at, sha256}], total_bytes, ...}``, newest first."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads"))

    def delete(self, browser_id: str, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads/{_file_name_segment(name)}"))


class _Browsers:
    """Headless Chromium with a persistent profile, driven over CDP. Off until
    the operator enables it; every call 404s while it is off."""
    def __init__(self, client: "Platinum"):
        self._c = client
        self.profiles = _BrowserProfiles(client)
        self.recordings = _BrowserRecordings(client)
        self.signing_keys = _BrowserSigningKeys(client)
        self.downloads = _BrowserDownloads(client)
        self.uploads = _BrowserUploads(client)
        self.extensions = _BrowserExtensions(client)
        self.credentials = _BrowserCredentials(client)

    def create(self, name: Optional[str] = None, idle_timeout_minutes: Optional[int] = None,
               region: Optional[str] = None, idempotency_key: Optional[str] = None,
               profile_id: Optional[str] = None,
               fingerprint: Union[dict[str, Any], bool, None] = None,
               proxy: Optional[dict[str, Any]] = None,
               cdp_access: Optional[str] = None,
               headful: Optional[bool] = None,
               web_bot_auth: Union[bool, dict[str, str], None] = None,
               metadata: Optional[Dict[str, str]] = None,
               max_duration_minutes: Optional[int] = None,
               on_expire: Optional[str] = None,
               record: Optional[bool] = None,
               viewport: Optional[Dict[str, int]] = None,
               console_events: Optional[bool] = None,
               solve_captchas: Optional[bool] = None,
               captcha: Optional[Dict[str, Any]] = None,
               mode: Optional[str] = None,
               extensions: Optional[List[str]] = None,
               credentials: Optional[List[str]] = None,
               exclusive: Optional[bool] = None,
               start_url: Optional[str] = None,
               persist: Optional[bool] = None) -> dict[str, Any]:
        """Returns once CDP is ready, with ``cdp_url`` and ``cdp_url_expires_at``.
        ``profile_id`` starts it with that saved profile's cookies and localStorage.
        ``exclusive=True`` (with ``profile_id``): this browser holds the profile until it is deleted,
        and every other create from it answers 409 ``profile_in_use`` with the holder's
        ``browser_id``. Needs the organization's browserAccounts grant.
        ``persist=True`` (needs ``profile_id``): every stop (pause, delete, the idle timeout,
        ``max_duration_minutes``) saves the browser into the profile first, and it holds the
        profile as ``exclusive=True`` does, without the grant.
        ``fingerprint`` (``{"country", "timezone", "locale", "platform"}``) is the desktop the
        browser presents, drawn from the profile (else the browser); ``False``: Chromium as it is.

        ``proxy`` routes the browser through a proxy: bring your own with
        ``{"server": "socks5://host:1080", "username": ..., "password": ..., "country": "DE"}``
        (http, https or socks5; credentials may instead ride in the URL), or Platinum's
        residential proxy with ``{"type": "managed", "country": "US"}``, targeted further with
        ``"state": "US-CA"`` (ISO 3166-2), ``"city": "Los Angeles"``, ``"asn": 7922`` or
        ``"network": "mobile"`` (a combination no provider of the deployment serves is refused
        with 400 ``residential_targeting_unsupported``; reads report ``exit_city``,
        ``exit_region``, ``exit_asn`` and ``exit_in_target``; an exit in another network
        than ``asn`` fails with 500 ``proxy_exit_asn_mismatch``, and ``"strict_target": True``
        fails one outside the state or city with 500 ``proxy_exit_outside_target``). The timezone and
        languages follow the proxy's ``country``, else the exit country (with a fingerprint on,
        its ``country`` defaults to the proxy's) and WebRTC never sends UDP around the proxy.
        For your own proxy, ``country`` routes nothing: your proxy picks the exit.
        Reads show ``proxy`` without its credentials. A proxy that refuses them fails the
        create with ``proxy_auth_failed``.
        ``cdp_access="restricted"``: a CDP client can drive pages but cannot read cookies
        (httpOnly included), request bodies or the browser's files. Default ``"full"``.
        ``console_events=True``: CDP clients (Playwright, Puppeteer) get the page's console calls and
        uncaught errors, and pages can tell a client is attached. Off by default: pages cannot tell,
        ``page.on("pageerror")`` never fires and ``page.on("console")`` hears only Chrome's own log
        entries. Fixed at create.
        ``headful=True`` runs a real Chromium window on a virtual 1920x1080 display instead of
        headless Chromium.
        ``web_bot_auth=True`` signs every http(s) request it sends (Web Bot Auth, RFC 9421) under the
        platform's key; ``web_bot_auth={"key_id": ...}`` under one of your organization's own keys
        (``browsers.signing_keys``).
        ``metadata`` (``{"owner": "u1"}``) tags the browser: reads return it and
        ``list(metadata=...)`` finds the browsers that carry it.
        ``max_duration_minutes`` (1 to 10080) caps how long it runs in one go: at ``expires_at``
        the server pauses it, or deletes it with ``on_expire="delete"``. The clock starts when it
        is ready and again at each resume. Omitted: no limit.
        ``record=True`` records every running period as an H.264 MP4 of the tab the agent is on,
        taken outside every page so no page can detect it (``browsers.recordings``).
        ``viewport`` (``{"width": 1280, "height": 720}``, width 500-1920, height 300-1080) is a headless
        browser's page viewport (``window.innerWidth`` x ``innerHeight``): the window is sized around
        it, nothing is emulated, and every tab opens at it. Omitted: the fingerprint's window.
        ``solve_captchas=True``: the browser clicks the checkbox of a Cloudflare Turnstile widget or
        challenge page itself, for any client (not reCAPTCHA, hCaptcha or GeeTest); refused with
        ``web_bot_auth`` or ``fingerprint=False``.
        ``mode="auto"`` (granted per organization), for a browser without ``profile_id``: the browser
        chooses what you leave out. It starts on its datacenter address, moves to a checked residential
        exit in ``fingerprint["country"]`` (US when none) when a site blocks it, keeps hosts that load
        directly off the exit, goes back after clean loads, solves CAPTCHAs when your organization may,
        and remembers per host what worked. ``proxy``, ``captcha`` and ``headful`` given beside it are
        kept as given.

        ``extensions`` (at most 5 ``bex_…`` ids from ``browsers.extensions.upload``) are loaded
        when Chromium starts. A browser with ``cdp_access="restricted"`` or a sealed profile refuses
        one whose permissions are not all on its allowlist, or whose content scripts do not all run
        in the page's own world (``"world": "MAIN"``): 400 ``extension_not_allowed``; an
        extension's ``restricted_blockers`` say why.


        ``captcha`` (``{"solve": "auto" | "manual" | "off", "max_solves": n, "max_spend_usd": x,
        "share_custom_proxy": bool}``) solves CAPTCHAs, granted per organization. ``"auto"`` (recommended):
        the browser solves what it meets and puts the token in the page, so your code needs no
        CAPTCHA call. ``"manual"``: only when ``captcha_solve`` asks. Each success is billed;
        failures are free. See docs/browsers-captcha.md.

        ``credentials`` (names or ``bcr_`` ids, ``browsers.credentials``) are the logins the browser
        may sign in with (``browsers.login``). They need restricted CDP: left out, ``cdp_access`` is
        ``"restricted"``.

        ``start_url`` (http or https, at most 4096 characters): the start tab opens it before the
        create returns, so the browser comes back already on that page. It returns once the
        navigation committed (the response headers arrived and the tab holds the document); the page
        may still be loading. It opens after the proxy, the profile's cookies and the request signer
        are in. With ``cdp_access="restricted"``, public web addresses only. A navigation that fails
        (``net::ERR_...``) or does not commit within 30 s fails the create: a
        :class:`ValidationError` with code ``start_url_failed`` (422)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", "/v1/browsers",
            json=_compact({"name": name, "idle_timeout_minutes": idle_timeout_minutes, "region": region, "cdp_access": cdp_access,
                           "profile_id": profile_id, "fingerprint": fingerprint, "proxy": proxy,
                           "headful": headful, "web_bot_auth": web_bot_auth, "metadata": metadata,
                           "max_duration_minutes": max_duration_minutes, "on_expire": on_expire, "record": record,
                           "viewport": viewport,
                           "console_events": console_events,
                           "solve_captchas": solve_captchas, "captcha": captcha, "mode": mode,
                           "extensions": extensions, "credentials": credentials, "exclusive": exclusive,
                           "start_url": start_url, "persist": persist}),
            headers={"idempotency-key": idempotency_key} if idempotency_key else None,
            timeout=_browser_wait(self._c)))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None,
             metadata: Optional[Dict[str, str]] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``. ``metadata`` keeps the browsers whose tags hold every pair."""
        return cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers", query={"limit": limit, "offset": offset, **_metadata_query(metadata)}))

    def get(self, browser_id: str) -> dict[str, Any]:
        """One browser. Carries ``usage``: an estimate of what it has used and cost since it was
        created, and ``expires_at`` when it has a ``max_duration_minutes``."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}"))

    def limits(self) -> dict[str, Any]:
        """The organization's running browsers against how many its pool fits, in this region,
        the idle timeout a create that names none gets, and ``prices``: dollars per GiB through
        the managed proxy (``residential_gib_usd``, both directions) on top of egress
        (``egress_gib_usd``)."""
        return cast("dict[str, Any]", self._c.request("GET", "/v1/browsers/limits"))

    def pause(self, browser_id: str) -> dict[str, Any]:
        """Closes every CDP WebSocket."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/pause", json={}, timeout=_browser_wait(self._c)))

    def resume(self, browser_id: str) -> dict[str, Any]:
        """Returns once CDP is ready again, with a fresh ``cdp_url``."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/resume", json={}, timeout=_browser_wait(self._c)))

    def delete(self, browser_id: str) -> dict[str, Any]:
        """Deletes the profile permanently. A ``persist`` browser saves into its profile first."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}", timeout=_browser_wait(self._c)))

    def events(self, browser_id: str, limit: Optional[int] = None, cursor: Optional[str] = None,
               since: Any = None) -> dict[str, Any]:
        """This browser's lifecycle events of the last 7 days, oldest first:
        ``{"rows", "has_more", "next_cursor", "retention_days"}``. Pass ``next_cursor`` back as
        ``cursor``. ``since`` (ISO 8601 string or datetime) starts from that time."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/events",
            query={"limit": limit, "cursor": cursor, "since": since.isoformat() if hasattr(since, "isoformat") else since}))

    def all_events(self, limit: Optional[int] = None, cursor: Optional[str] = None,
                   since: Any = None) -> dict[str, Any]:
        """Every browser's lifecycle events of the last 7 days, oldest first. Same page shape as ``events``."""
        return cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers/events",
            query={"limit": limit, "cursor": cursor, "since": since.isoformat() if hasattr(since, "isoformat") else since}))

    def captcha_solve(self, browser_id: str, type: Optional[str] = None, action: Optional[str] = None) -> dict[str, Any]:
        """Solve the CAPTCHAs open in the browser's pages now (``type`` picks one kind; ``action`` is
        for reCAPTCHA v3, whose token comes back). Billed per success. Returns ``{"captchas": [...]}``."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/captcha/solve",
            json=_compact({"type": type, "action": action}), timeout=150.0))

    def captcha(self, browser_id: str, limit: Optional[int] = None) -> dict[str, Any]:
        """What the browser solved, passed and spent: ``{settings, totals, solves}``, newest first."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/captcha", query={"limit": limit}))

    def cdp_url(self, browser_id: str, ttl_seconds: Optional[int] = None,
                rotate: Optional[bool] = None) -> dict[str, Any]:
        """Mint a CDP URL (a credential). Works while paused; connecting then wakes the browser."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/cdp-url",
            json=_compact({"ttl_seconds": ttl_seconds, "rotate": rotate})))

    def login(self, browser_id: str, credential: str) -> dict[str, Any]:
        """Sign the browser in with one of its credentials (by name or id). The browser types the
        username, the password and a TOTP code in a tab no CDP client can see, starting at the
        credential's own login_url, on its exact origins only, and the session's cookies become the browser's. Answers
        ``{status, credential_id, origin, typed, steps, cookies, duration_ms}``; ``status`` is
        ``logged_in``, ``no_login_form``, ``login_failed``, ``needs_code``, ``other_origin``, ``insecure``,
        ``unexpected_form`` or ``cross_origin_form``."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/login",
            json={"credential": credential}, timeout=_browser_wait(self._c)))

    def attach_credentials(self, browser_id: str, credentials: List[str]) -> dict[str, Any]:
        """Let the browser sign in with more credentials (names or ids)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/credentials", json={"credentials": credentials}))

    def detach_credential(self, browser_id: str, credential: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/credentials/{_resource_id_segment(credential, 'credential')}"))

    def save_profile(self, browser_id: str, profile_id: str, format: Optional[str] = None,
                     service_worker_cache: Optional[bool] = None,
                     require_origins: Optional[List[str]] = None,
                     min_cookies: Optional[int] = None) -> dict[str, Any]:
        """Save this running browser into the profile: its cookies and localStorage, or
        (``format="full"``) a new version of its whole profile directory, which restarts its
        Chromium (``chromium_restarted``: open tabs close, CDP connections drop). The profile's own
        format when ``format`` is left out. ``service_worker_cache=True`` keeps the Cache API
        storage of service workers in a full save. Answers with counts, not values.

        A guarded save (a cookie save, not ``format="full"``): ``require_origins`` (http(s) origins
        such as ``"https://github.com"``) the browser's cookie jar must hold cookies for,
        ``min_cookies`` of them each (default 1; alone, for the whole jar). A jar short of it is
        refused with :class:`ConflictError`, code ``profile_save_refused`` (its body names
        ``missing_origins`` and ``cookie_count``), and the profile is left as it was: a signed-out
        browser cannot replace a good profile."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/save-profile",
            json=_compact({"profile_id": profile_id, "format": format, "service_worker_cache": service_worker_cache,
                           "require_origins": require_origins, "min_cookies": min_cookies}),
            timeout=_browser_wait(self._c)))

    def load_profile(self, browser_id: str, profile_id: str) -> dict[str, Any]:
        """Load a profile into this running browser, replacing what it stores: a state replaces its
        cookies and localStorage; a full profile its whole profile directory, which restarts its
        Chromium (``chromium_restarted``: open tabs close, CDP connections drop). A ``persist``
        browser loads only its own profile. Answers with the profile's counts, not values."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/load-profile",
            json={"profile_id": profile_id}, timeout=_browser_wait(self._c)))

    def live_url(self, browser_id: str, mode: Optional[str] = None,
                 ttl_seconds: Optional[int] = None,
                 allowed_origins: Optional[List[str]] = None,
                 allow_subdomains: Optional[bool] = None) -> dict[str, Any]:
        """A link to the browser's screen: ``url`` to show or embed in an iframe, ``cdp_url``
        for a viewer of your own, and for a headful browser ``screen_url``, its whole screen as
        RFB (VNC) in a WebSocket for noVNC or any RFB 3.8 client (``None`` when headless).
        ``mode="view"`` (default) watches; ``"control"`` also sends mouse, keys and text;
        ``"drive"`` also opens, closes and moves tabs on the public web. None can run script in
        the browser's existing pages or read cookies: the control plane enforces it.
        ``allowed_origins`` (``"control"`` or ``"drive"`` only): while the link is connected,
        every top-level page in the browser stays on these http(s) origins, e.g.
        ``["https://www.linkedin.com"]``; clicks, redirects, form posts, scripts, new tabs and
        the link's own address bar that would leave them are stopped in the browser. The
        agent's CDP connection is not limited. ``allow_subdomains=True`` allows each origin's
        site and every host under it.
        ``cdp_url(rotate=True)`` revokes every link."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/live-url",
            json=_compact({"mode": mode, "ttl_seconds": ttl_seconds,
                           "allowed_origins": allowed_origins, "allow_subdomains": allow_subdomains})))

    def revoke_live_url(self, browser_id: str, link_id: str) -> dict[str, Any]:
        """New connections on the link are refused, and open ones close."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/live-url/{_resource_id_segment(link_id, 'live link id')}"))

    @property
    def handoff(self) -> "_BrowserHandoff":
        """Hand the browser to a person and back: ``start``, ``get``, ``complete``."""
        return _BrowserHandoff(self._c)

    def set_file_input(self, cdp: Any, selector: str, paths: Union[str, List[str]]) -> None:
        """Put files the browser holds (``uploads.create``'s ``path``) on the file input ``selector``
        matches, over a CDP session you hold on the page: Playwright's
        ``page.context.new_cdp_session(page)``. Sends ``DOM.setFileInputFiles``, which a
        restricted browser takes for uploaded files only. The page sees the files as if a person
        had chosen them."""
        files = [paths] if isinstance(paths, str) else list(paths)
        doc = cdp.send("DOM.getDocument", {"depth": 0})
        found = cdp.send("DOM.querySelector", {"nodeId": doc["root"]["nodeId"], "selector": selector})
        if not found.get("nodeId"):
            raise ValueError(f"no element matches {selector!r}")
        cdp.send("DOM.setFileInputFiles", {"nodeId": found["nodeId"], "files": files})


class _BrowserProfiles:
    """Saved browser profiles. A profile holds live session cookies: treat it as a credential."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, name: Optional[str] = None, exportable: Optional[bool] = None,
               metadata: Optional[Dict[str, str]] = None, external_id: Optional[str] = None,
               format: Optional[str] = None) -> dict[str, Any]:
        """An empty profile; fill it with ``browsers.save_profile`` or ``upload``.
        ``format="full"`` keeps the whole Chromium profile directory (``upload_archive``,
        ``save_profile(..., format="full")``).
        ``exportable=False`` makes it sealed: it loads and saves, and ``download`` is refused
        (403 ``profile_sealed``) for every key. ``metadata`` tags it. ``external_id`` is your own id
        for it (your user's account id), unique in the organization: when the organization already
        has a profile with it, that profile is answered as it is (``created: False``), so a retried
        create never makes a second one; ``name`` may then be left out. ``external_id`` needs the
        organization's browserAccounts grant (403 ``browser_accounts_not_enabled`` without it)."""
        if name is None and external_id is None:
            raise ValueError("give a name or an external_id")
        return cast("dict[str, Any]", self._c.request(
            "POST", "/v1/browsers/profiles",
            json=_compact({"name": name, "format": format, "exportable": exportable, "metadata": metadata, "external_id": external_id})))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None,
             metadata: Optional[Dict[str, str]] = None, external_id: Optional[str] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``. ``metadata`` keeps the profiles whose tags hold every pair;
        ``external_id`` keeps the one profile with it."""
        return cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers/profiles",
            query={"limit": limit, "offset": offset, "external_id": external_id, **_metadata_query(metadata)}))

    def find_by_external_id(self, external_id: str) -> Optional[dict[str, Any]]:
        """The profile with this external_id, or None: one ``list(external_id=...)`` read."""
        if not isinstance(external_id, str) or not external_id:
            raise ValueError("find_by_external_id: give a non-empty external_id")
        page = cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers/profiles", query={"external_id": external_id, "limit": 1}))
        rows = page.get("rows") or []
        return cast("dict[str, Any]", rows[0]) if rows else None

    def get(self, profile_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}"))

    def upload_archive(self, profile_id: str, archive: bytes) -> dict[str, Any]:
        """A new version of a full profile from a tar.zst of a Chromium user-data-dir
        (``tar -C <dir> -cf - . | zstd``). Checked whole before it is kept."""
        return cast("dict[str, Any]", self._c.request(
            "PUT", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/archive",
            content=archive, headers={"content-type": "application/zstd"}, timeout=_browser_wait(self._c)))

    def download_archive(self, profile_id: str) -> bytes:
        """The current version's tar.zst (a credential). A sealed profile refuses it (403 ``profile_sealed``)."""
        return cast(bytes, self._c.request(
            "GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/archive",
            raw=True, timeout=_browser_wait(self._c)))

    def versions(self, profile_id: str) -> dict[str, Any]:
        """The kept versions of a full profile, newest first: ``{id, format, current, versions}``."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/versions"))

    def rollback(self, profile_id: str, version: int) -> dict[str, Any]:
        """Make a kept version the one browsers load."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/rollback", json={"version": version}))

    def release_lease(self, profile_id: str) -> dict[str, Any]:
        """Take the profile back from the browser that holds it
        (``exclusive_browser_id``); that browser saves nothing more into it."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/lease"))

    def usage(self, profile_id: str) -> dict[str, Any]:
        """What the browsers started from the profile sent, through the residential proxy too:
        ``{browsers, egress_bytes, residential_bytes, estimated_cost_usd, breakdown_usd}`` over this
        region's browsers, deleted ones included. Needs the organization's browserAccounts grant
        (403 ``browser_accounts_not_enabled`` without it)."""
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/usage"))

    def update(self, profile_id: str, exportable: Optional[bool] = None,
               metadata: Optional[Dict[str, str]] = None, external_id: Optional[str] = None,
               clear_external_id: bool = False) -> dict[str, Any]:
        """Seal the profile (``exportable=False``, for good), replace its metadata, or set
        ``external_id`` (``clear_external_id=True`` removes it). ``exportable=True`` on a sealed
        profile is refused (409 ``profile_sealed``); an external_id another profile has, with 409
        ``external_id_taken``."""
        if clear_external_id and external_id is not None:
            raise ValueError("give external_id or clear_external_id, not both")
        body: dict[str, Any] = _compact({"exportable": exportable, "metadata": metadata, "external_id": external_id})
        if clear_external_id:
            body["external_id"] = None
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}", json=body))

    def delete(self, profile_id: str) -> dict[str, Any]:
        """Browsers started from it keep what they loaded."""
        return cast("dict[str, Any]", self._c.request("DELETE", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}"))

    def upload(self, profile_id: str, state: dict[str, Any]) -> dict[str, Any]:
        """Replace the state with a Playwright storageState (at most 4 MiB)."""
        return cast("dict[str, Any]", self._c.request(
            "PUT", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/state", json=state))

    def download(self, profile_id: str) -> dict[str, Any]:
        """The state, ready for ``new_context(storage_state=...)``. A sealed profile refuses it
        (403 ``profile_sealed``)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/state"))


class _BrowserExtensions:
    """Your organization's Chrome extensions. Load them into a browser:
    ``browsers.create(extensions=[ext["id"]])``."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def upload(self, data: bytes, name: Optional[str] = None,
               allow_permissions: Optional[List[str]] = None) -> dict[str, Any]:
        """A CRX or a zip of an unpacked extension (manifest_version 3), at most 10 MiB.
        ``allow_permissions`` names the dangerous permissions you allow it (``debugger``,
        ``nativeMessaging``, ``proxy``, ``privacy``); one asked for and not allowed refuses the
        upload (400 ``extension_permission_refused``)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", "/v1/browsers/extensions", content=bytes(data),
            headers={"content-type": "application/octet-stream"},
            query={"name": name, "allow_permissions": ",".join(allow_permissions) if allow_permissions else None}))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page, newest first: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers/extensions", query={"limit": limit, "offset": offset}))

    def get(self, extension_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/extensions/{_resource_id_segment(extension_id, 'extension id')}"))

    def delete(self, extension_id: str) -> dict[str, Any]:
        """Browsers created with it keep their copy."""
        return cast("dict[str, Any]", self._c.request("DELETE", f"/v1/browsers/extensions/{_resource_id_segment(extension_id, 'extension id')}"))


class _BrowserCredentials:
    """Logins your browsers sign in with (``browsers.login``): a username, a password and an
    optional TOTP secret for exact https origins. They are write-only: reads show the name,
    the origins, the login URL and ``has_totp``, never a value."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, name: str, origins: List[str], username: str, password: str,
               totp_secret: Union[str, dict[str, Any], None] = None, login_url: Optional[str] = None) -> dict[str, Any]:
        """``origins`` are exact https origins (``https://host[:port]``, no wildcard). ``totp_secret``
        is the base32 secret shown beside a QR code, an ``otpauth://totp/`` URI, or
        ``{"secret", "digits", "period", "algorithm"}``."""
        return cast("dict[str, Any]", self._c.request("POST", "/v1/browsers/credentials", json=_compact({
            "name": name, "origins": origins, "login_url": login_url, "username": username, "password": password, "totp_secret": totp_secret})))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", self._c.request("GET", "/v1/browsers/credentials", query={"limit": limit, "offset": offset}))

    def get(self, credential: str) -> dict[str, Any]:
        """By name or id."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}"))

    def update(self, credential: str, *, name: Optional[str] = None, origins: Optional[List[str]] = None,
               login_url: Optional[str] = None, username: Optional[str] = None, password: Optional[str] = None,
               totp_secret: Union[str, dict[str, Any], None] = None, remove_totp: bool = False,
               remove_login_url: bool = False) -> dict[str, Any]:
        """Any field. A new password also lifts the stop after refused logins."""
        body: dict[str, Any] = _compact({"name": name, "origins": origins, "login_url": login_url, "username": username,
                                          "password": password, "totp_secret": totp_secret})
        if remove_totp:
            body["totp_secret"] = None
        if remove_login_url:
            body["login_url"] = None
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}", json=body))

    def delete(self, credential: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("DELETE", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}"))


class _BrowserSigningKeys:
    """Your organization's own Web Bot Auth signing keys (Ed25519). Reads show the public key
    only; a private key is stored sealed and never returned. Sign with one:
    ``browsers.create(web_bot_auth={"key_id": key["id"]})``."""
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, name: Optional[str] = None, signature_agent: Optional[str] = None,
               private_key: Union[str, dict[str, Any], None] = None) -> dict[str, Any]:
        """Generate a key, or upload ``private_key`` (PKCS#8 PEM text, or a JWK with
        ``kty="OKP"``, ``crv="Ed25519"`` and ``d``). ``signature_agent`` is your own
        directory URL; omitted, Platinum hosts a directory for your organization."""
        return cast("dict[str, Any]", self._c.request("POST", "/v1/browsers/signing-keys", json=_compact(
            {"name": name, "signature_agent": signature_agent, "private_key": private_key})))

    def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", self._c.request(
            "GET", "/v1/browsers/signing-keys", query={"limit": limit, "offset": offset}))

    def get(self, key_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}"))

    def rotate(self, key_id: str, overlap_seconds: Optional[int] = None,
               private_key: Union[str, dict[str, Any], None] = None) -> dict[str, Any]:
        """A new key beside this one, which keeps signing until ``overlap_seconds`` pass (default 86400)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}/rotate",
            json=_compact({"overlap_seconds": overlap_seconds, "private_key": private_key})))

    def delete(self, key_id: str) -> dict[str, Any]:
        """Browsers using it move to the newest key of its rotation line, or stop signing."""
        return cast("dict[str, Any]", self._c.request("DELETE", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}"))


class _Regions:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        """Regions with at least one ready host: ``{region, label, gpuAvailable,
        api_url}``. ``api_url`` is the API host that serves the region (the
        default host for a region without one of its own); regional routing
        reads it. Servers that predate it leave it out."""
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/regions"))


class _Health:
    def __init__(self, client: "Platinum"):
        self._c = client

    def check(self) -> dict[str, Any]:
        """``status`` and ``ts``, plus ``version`` (``git:<sha>``) and ``commit`` (the sha, or None) of the build that answered."""
        return cast("dict[str, Any]", self._c.request("GET", "/health"))


# ───────────────────────── sandbox handle ─────────────────────────


# Poll cadence (seconds) once a server-side wait (``?wait_for_state=``, capped
# at 60s by the API) has returned before the target state. Polls GET rather
# than re-issuing the POST: a create cannot be re-sent, and re-sending /start
# after a failure would start the sandbox again.
_WAIT_CONTINUE_INTERVAL = 1.0


def _poll_timeout(http: Any, left: float) -> Optional[float]:
    """Per-request timeout for one wait poll: the time left of the wait's
    budget, never longer than the client's own timeout. ``None`` (the client
    default) for the single poll a non-positive budget still gets."""
    if left <= 0:
        return None
    cur = getattr(getattr(http, "timeout", None), "read", None)
    return left if cur is None else min(left, cur)


def _terminal_message(sandbox_id: str, last: dict[str, Any]) -> str:
    detail = f": {last['errorMessage']}" if last.get("errorMessage") else ""
    return f"sandbox {_resource_id_segment(sandbox_id, 'sandbox id')} terminal: {last.get('state')}{detail}"


def _wait_timeout_message(sandbox_id: str, target: str, last: dict[str, Any]) -> str:
    return f"sandbox {_resource_id_segment(sandbox_id, 'sandbox id')}: timeout waiting for {target} (last: {last.get('state')})"


def _settled(r: Any, s: dict[str, Any], sandbox_id: str) -> dict[str, Any]:
    """The POST's response with the state the follow-up poll settled on."""
    out: dict[str, Any] = dict(r) if isinstance(r, dict) else {}
    out["id"] = s.get("id") or sandbox_id
    out["state"] = s.get("state")
    if s.get("hostId"):
        out["host_id"] = s["hostId"]
    return out



# ``resume=True`` on exec/run_code: the API starts a stopped sandbox before the
# call (docs/sandboxes.md#resume-on-call). The start waits up to 60 s on the
# server, so the client's deadline grows by that much.
_RESUME_SLACK_S = 60.0


def _resume_query(resume: bool) -> str:
    return "?resume=true" if resume else ""


def _resume_slack_s(resume: bool) -> float:
    return _RESUME_SLACK_S if resume else 0.0

class Sandbox:
    def __init__(self, client: Platinum, sandbox_id: str, *,
                 state: Optional[str] = None, name: Optional[str] = None,
                 host_id: Optional[str] = None,
                 exposed: Optional[list[dict[str, Any]]] = None):
        self._c = client
        self.id = sandbox_id
        self.name = name
        self.host_id = host_id
        # Ports pre-exposed via the inline `expose:` field on create — list of
        # {port, url, token?, public}. Empty when the spawn wasn't expose-on-create.
        self.exposed: list[dict[str, Any]] = exposed or []
        self.files = _SandboxFiles(self)
        self.secrets = _SandboxSecrets(self)
        # Managed processes — the only way to run something that outlives the
        # call that started it. `exec` SIGKILLs its process group on return.
        self.process = _SandboxProcesses(self)
        #: EXPERIMENTAL: coding agents working in this sandbox.
        self.agents = _SandboxAgents(self)
        #: Volumes mounted on this sandbox. ``sbx.volumes.get("/data").commit()``
        #: is one request: the handle itself makes none.
        self.volumes = _SandboxVolumes(self)

    def exposed_url(self, port: int) -> Optional[str]:
        """URL of an exposed port — from the inline expose at create or a later
        .expose() call — or None if that port isn't exposed."""
        for e in self.exposed:
            if e.get("port") == port:
                return cast("Optional[str]", e.get("url"))
        return None

    # ── lifecycle ──
    def refresh(self) -> dict[str, Any]:
        s = self._c.sandboxes.get(self.id)
        self.host_id = s.get("hostId", self.host_id)
        self.name = s.get("name")
        return s

    def wait_running(self, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        """Block until the sandbox reaches state='running'."""
        return self.wait_state("running", timeout=timeout, interval=interval)

    def wait_state(self, target: str, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        """Block until the sandbox reaches ``target`` (e.g. 'stopped' after
        .stop()/.pause()). Raises PlatinumError on a terminal failure state (or, when
        waiting for 'running', a sandbox settled as stopped or archived: call
        start() first) and PlatinumTimeoutError on deadline. Each poll's request timeout is the
        time left, so a slow poll cannot stretch the wait past ``timeout``.
        Always polls at least once."""
        return self._wait_until(target, time.time() + timeout, interval, fail_fast_settled=True)

    def _wait_until(self, target: str, deadline: float, interval: float, *,
                    poll_past_deadline: bool = True,
                    fail_fast_settled: bool = False,
                    last: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """The poll loop behind wait_state and the waited lifecycle calls.
        ``poll_past_deadline=False`` (lifecycle continuations: the server
        already held the POST for the budget) raises without polling once the
        deadline has passed; ``last`` seeds the error with the POST's state."""
        if target == "paused":
            target = "stopped"  # a paused sandbox is reported as stopped
        path = f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}"
        first = True
        while True:
            left = deadline - time.time()
            if left <= 0 and not (first and poll_past_deadline):
                break
            first = False
            try:
                s = cast("dict[str, Any]", self._c.request("GET", path, timeout=_poll_timeout(self._c._http, left)))
            except PlatinumTimeoutError:
                if time.time() >= deadline:
                    break  # the poll was cut because the budget ran out
                raise
            self.host_id = s.get("hostId", self.host_id)
            self.name = s.get("name")
            last = s
            st = s.get("state")
            if st == target:
                return s
            if (st or "").startswith("failed") or st in ("lost", "deleted"):
                raise PlatinumError(0, s, _terminal_message(self.id, s), "terminal_state")
            # A stopped or archived sandbox never becomes running by itself,
            # so polling on would only spin to the deadline.
            if fail_fast_settled and target == "running" and st in ("stopped", "archived"):
                raise PlatinumError(0, s, f"sandbox {self.id} is {st}, not starting: call start() before waiting for running", "not_running")
            if time.time() + interval >= deadline:
                break
            time.sleep(interval)
        last = last or {}
        raise PlatinumTimeoutError(last, _wait_timeout_message(self.id, target, last))

    def delete(self) -> None:
        self._c.sandboxes.delete(self.id)

    def pause(self, wait_timeout_ms: int = 30_000) -> None:
        """Pause the sandbox (alias of stop(): memory and disk are kept) and
        return once it has settled. A paused sandbox reports state 'stopped';
        bring it back with resume() or start()."""
        r = self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/pause", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_timeout_ms},
            timeout=wait_timeout_ms / 1000.0 + 30.0)
        if not isinstance(r, dict) or r.get("state") != "stopped":
            self.wait_state("stopped", timeout=wait_timeout_ms / 1000.0)

    def resume(self, wait_timeout_ms: int = 30_000) -> None:
        """Resume a paused sandbox (alias of start(): memory and disk come back)
        and return once it is running, as pause() returns once it is stopped. A
        command sent right after resume() reaches a running sandbox instead of
        a 409 sandbox_not_running. One budget covers the server's hold and the
        polls after it, as in start(). Restoring an archived sandbox can take
        longer than the 30 s default: pass a larger ``wait_timeout_ms``."""
        started = time.time()
        r = self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resume", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_timeout_ms},
            timeout=wait_timeout_ms / 1000.0 + 30.0)
        if isinstance(r, dict) and r.get("state") == "running":
            return
        self._wait_until("running", started + wait_timeout_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                             poll_past_deadline=False, last=r)

    def fork(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/fork", json={}))

    def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                 clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Take a DISK snapshot. The scrub flags wipe secrets before the disk
        image is taken (useful for snapshots that will be shared). ``name`` is
        deprecated: the API ignores it, so it is no longer sent and passing it
        emits a DeprecationWarning.

        Snapshots capture disk state only. RAM and running processes are NOT
        captured, so clone()/restore() cold-boot the snapshot disk and tmpfs
        paths like /tmp come back empty. Memory state is preserved only across
        stop()/start() (and their pause()/resume() aliases).

        Even on that memory-preserving path, a nested hypervisor running inside
        the sandbox (qemu/KVM, an Android emulator) must be cold-restarted
        after a resume: its guest CPU state is not part of what gets restored,
        and process-bound transports such as ADB will not recover on their own.

        A slow snapshot returns 202 with state='in_progress' — poll
        list_snapshots() for the row."""
        if name is not None:
            _warn_deprecated(_SNAPSHOT_NAME_DEPRECATED)
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshot",
                               json=_compact({"scrub_env": scrub_env,
                                              "clear_tmp": clear_tmp,
                                              "clear_ssh_keys": clear_ssh_keys})))

    def archive(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/archive", json={})

    def rename(self, name: Optional[str]) -> dict[str, Any]:
        """Set or clear this sandbox's display label. Raises PlatinumError(409)
        if another active sandbox already uses the name."""
        s = self._c.sandboxes.rename(self.id, name)
        self.name = s.get("name")
        return s

    def set_auto_resume(self, enabled: bool) -> dict[str, Any]:
        """Whether an inbound request to an exposed port may wake this sandbox
        while it is stopped. Off = only ``start()``/``resume()`` bring it back."""
        return self._c.sandboxes.update(self.id, auto_resume=enabled)

    def create_key(self, name: Optional[str] = None,
                   expires_at: Any = None) -> dict[str, Any]:
        """Mint an API key confined to this sandbox (scope ``sandbox:<id>``): it
        acts on this sandbox and its direct children, and creates sandboxes only
        as its children. Called with a key that is itself confined to a sandbox,
        it works only on that sandbox's direct children, so each level of an
        agent tree gets its own, narrower key. Expires in 24 h by default, at
        most 30 days, never after the calling key. ``token`` is returned only here."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys",
            json=_key_body(name, expires_at)))

    def list_keys(self) -> list[dict[str, Any]]:
        """The live keys confined to this sandbox that create_key() minted."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys")
        return list((r or {}).get("keys") or [])

    def revoke_key(self, key_id: str) -> dict[str, Any]:
        """Revoke one of this sandbox's keys, and every key minted from it."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys/"
                      f"{_resource_id_segment(key_id, 'key id')}"))

    def set_env(self, env: Dict[str, Optional[str]]) -> dict[str, Any]:
        """Merge environment variables into this sandbox. A ``None`` value
        REMOVES that key; keys you do not mention are left untouched.

        New commands and processes (exec, processes, run_code) see the change
        at once, removals included. Processes already running, and anything
        started from the guest's boot environment (services started at boot,
        terminal shells), keep the old environment until the sandbox's next
        cold boot. The new values also persist across cold boots.

        Values are never echoed back: the response carries key names only
        (``env_var_keys``)."""
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/env", json={"env": env}))

    def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/backup", json={}))

    def kill(self) -> None:
        """Alias of delete() — the name most sandbox users reach for first."""
        self.delete()

    def stop(self, wait_for_stopped: bool = False,
             wait_timeout_ms: Optional[int] = None,
             memory: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/stop — stop the VM, keep identity + disk (restart later
        with .start()). ``wait_for_stopped`` holds the response server-side
        until the host confirms. The server caps that hold at 60s; past it the
        SDK polls until ``stopped`` or ``wait_timeout_ms``, then raises
        PlatinumTimeoutError. ``memory="discard"`` stops without a memory
        image: the next start cold-boots the kept disk."""
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        started = time.time()
        r = cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/stop",
            json={"memory": memory} if memory else {},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))
        if not wait or (isinstance(r, dict) and r.get("state") == "stopped"):
            return r
        s = self._wait_until("stopped", started + wait_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                             poll_past_deadline=False, last=r)
        return _settled(r, s, self.id)

    def start(self, wait_for_running: bool = False,
              wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/start — start a stopped/archived sandbox (also retries a
        transiently failed resume). Idempotent: a start already in flight is
        joined (202), a running sandbox answers 200. Same wait semantics as
        .stop(): a waited start returns only once ``running``, or raises."""
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        started = time.time()
        r = cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))
        if not wait or (isinstance(r, dict) and r.get("state") == "running"):
            return r
        s = self._wait_until("running", started + wait_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                             poll_past_deadline=False, last=r)
        return _settled(r, s, self.id)

    def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox
        and cold-boot it at the new size. Disk survives; in-memory state does
        not. disk_gb can only grow."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resize",
                               json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    def clone(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/clone — boot a NEW sandbox from one of this sandbox's
        snapshots (latest when omitted). The source keeps running."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/clone",
                               json=_compact({"snapshot_id": snapshot_id})))

    def list_snapshots(self) -> list[dict[str, Any]]:
        """GET /:id/snapshots — snapshots taken of this sandbox (newest first)."""
        return cast("list[dict[str, Any]]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots"))

    def delete_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        """DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}"))

    def restore(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/restore — roll THIS sandbox back to a snapshot (latest
        when omitted). Returns state='resuming'; wait_running() to block."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore",
                               json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    def restore_from_backup(self) -> dict[str, Any]:
        """POST /:id/restore-from-backup — rebuild this sandbox from its
        off-host backup (409 when no backup exists)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore-from-backup", json={}))

    # ── exec / run-code ──
    def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000, resume: bool = False) -> ExecResult:
        """Run a command. Pass argv (``["ls","-la"]``, direct execve) or a
        plain string (``"echo hi && ls"``, wrapped in sh -c by the API).
        ``resume=True`` starts a stopped or archived sandbox first
        (``?resume=true``) instead of the API answering 409 sandbox_not_running."""
        # Sent as asked. A ``timeout_ms`` above MAX_EXEC_TIMEOUT_MS is clamped
        # by the API, which says so on the response — refusing it here would
        # break callers whose commands finish well inside the budget anyway.
        #
        # Client deadline sits comfortably above the server's own guest timeout
        # + queued-path hold so the server always answers first.
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/exec{_resume_query(resume)}",
                            json={"cmd": cmd, "timeout_ms": timeout_ms},
                            timeout=timeout_ms / 1000.0 + 10.0 + _resume_slack_s(resume))
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))

    def sh(self, script: str, timeout_ms: int = 30_000, resume: bool = False) -> ExecResult:
        return self.exec(["sh", "-c", script], timeout_ms=timeout_ms, resume=resume)

    def run_code(self, code: str, lang: Optional[str] = None, timeout_ms: int = 30_000, resume: bool = False,
                 context: Optional[str] = None, reset: bool = False) -> ExecResult:
        """Run a snippet. When ``lang`` is omitted the sandbox's create-time
        ``language`` applies (server default: python). With ``context``, it runs
        in that named Python interpreter, which keeps variables, imports and
        loaded data between calls, and the result carries ``results`` and
        ``exception``. ``reset=True`` starts the context fresh first."""
        body = _run_code_body(code, lang, timeout_ms, context, reset)
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/run-code{_resume_query(resume)}",
                            json=body, timeout=timeout_ms / 1000.0 + 10.0 + _resume_slack_s(resume))
        return _run_code_result(r)

    # ── networking ──
    def expose(self, port: int, public: Optional[bool] = None,
               ttl_seconds: Optional[int] = None,
               protocol: Optional[str] = None,
               proxy_protocol: Optional[bool] = None,
               direct: Optional[bool] = None) -> dict[str, Any]:
        """POST /:id/expose — publish a port through the edge proxy. Default is
        a private HMAC-token URL; ``public=True`` skips the token.
        ``ttl_seconds`` bounds how long the signed URL stays valid.
        ``protocol="tcp"`` publishes a raw TCP port (a game server, a database)
        at ``res["host"]:res["public_port"]`` instead; always public.
        ``proxy_protocol=True`` (tcp only) hands the guest a PROXY v1 line with
        the client address. ``direct=True`` (tcp only) also opens the port on
        the sandbox's host, returned as ``res["direct_url"]``: one hop for
        latency-sensitive clients such as games."""
        res = cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose",
                               json=_compact({"port": port, "public": public,
                                              "ttl_seconds": ttl_seconds,
                                              "protocol": protocol,
                                              "proxy_protocol": proxy_protocol,
                                              "direct": direct})))
        # keep the local cache (and exposed_url()) in sync with this post-create expose
        entry: dict[str, Any] = {"port": port, "url": res.get("url"),
                                 "token": res.get("token"), "public": res.get("token") is None}
        self.exposed = [e for e in self.exposed if e.get("port") != port] + [entry]
        return res

    def unexpose(self, port: int) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/{_port_segment(port)}")
        self.exposed = [e for e in self.exposed if e.get("port") != port]

    def revoke_expose_token(self, token: str, reason: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/expose/revoke — kill ONE leaked preview token without
        tearing down the port (other clients' tokens keep working)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/revoke",
                               json=_compact({"token": token, "reason": reason})))

    def set_egress_policy(self, mode: str, cidrs: List[str]) -> dict[str, Any]:
        """POST /:id/egress-policy — outbound network policy (nftables on the
        host). ``mode`` names the LIST's role, not the default verdict:
        'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
        'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
        Kill all egress: mode='deny', cidrs=[] (or mode='allow', ['0.0.0.0/0'])."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/egress-policy",
                               json={"mode": mode, "cidrs": cidrs}))

    def update_network(self, network: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """POST /:id/network — replace this sandbox's egress policy in place,
        no restart.

        REPLACE, not merge: the argument is the complete new policy and
        ``update_network({})`` clears every rule. Merging would make "lock this
        down" depend on whatever was set before, which is the wrong default for
        a security control.

            sbx.update_network({"allow_internet_access": False})
            sbx.update_network({
                "deny_out": lambda ctx: [ctx.all_traffic],
                "allow_out": ["api.example.com"],
            })
        """
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network", json=serialize_network(network or {})))

    def get_network(self) -> dict[str, Any]:
        """GET /:id/network — the policy currently in force. ``pending: True``
        means it was stored while the sandbox was not running and the next start
        applies it before the guest's first packet."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network"))

    def get_blocked_connections(self) -> dict[str, Any]:
        """GET /:id/network/blocked — the egress this sandbox's policy denied
        (proxy refusals by name, firewall drops by address, DNS refusals by
        name), newest first. Each entry: destination, port, protocol, via,
        count, first_seen, last_seen. Held in the host's memory: a sandbox that
        is not running answers ``live: False`` with no entries."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network/blocked"))

    def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        """POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    def metrics(self) -> dict[str, Any]:
        """GET /:id/metrics — allocated resources + live cpu/mem/disk
        utilisation (live values are None until the first heartbeat sample,
        ~30s after start)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/metrics"))

    def events(self, limit: Optional[int] = None, before: Optional[str] = None) -> dict[str, Any]:
        """GET /:id/events — what happened to this sandbox (failed starts,
        retries, disk pressure, ...), newest first, as ``{"events": [...],
        "next_cursor": ...}``. ``limit`` defaults to 50 (max 200); ``before`` is
        the previous page's ``next_cursor``."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/events",
                               query={"limit": limit, "before": before}))

    def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        """GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours,
        cost) plus live utilisation; ``since_ms`` bounds the window."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/usage",
                               query={"since_ms": since_ms}))

    def __repr__(self) -> str:
        return f"<Sandbox id={self.id}>"



#: The largest file body ``files.write()`` sends in one request. The edge in
#: front of the API refuses a request body over 100 MB with an HTML 413 that never
#: reaches the API, so a larger write goes up in parts of this size and the guest
#: joins them. A control plane whose per-write limit is lower answers 413 with
#: ``max_bytes``, and the write is redone in parts of that size.
FILE_WRITE_PART_BYTES = 64 * 1024 * 1024
_FILE_WRITE_PARTS_IN_FLIGHT = 4
# The most parts one files.write() sends: 16 GiB at 64 MiB each.
_FILE_WRITE_MAX_PARTS = 256
# Joins the parts into the destination in place: an existing file keeps its inode and mode. Every
# part must exist first, so a join missing one never touches the destination. The parts are
# removed whatever happens.
_JOIN_PARTS_SH = ('d=$1; shift; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; '
                  '[ $rc = 0 ] && { cat -- "$@" > "$d"; rc=$?; }; rm -f -- "$@"; exit $rc')
# Joins the parts into a sibling temp file, flushes it and renames it over the destination.
_JOIN_PARTS_ATOMIC_SH = ('d=$1; t=$2; shift 2; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; '
                         '[ $rc = 0 ] && { cat -- "$@" > "$t" && sync -- "$t" && mv -f -- "$t" "$d"; rc=$?; }; '
                         'rm -f -- "$@" "$t"; exit $rc')

def _write_limit_from(e: BaseException) -> Optional[int]:
    """The per-write limit a 413 from the API states (``max_bytes``), or None (the edge's HTML 413 states none)."""
    if not isinstance(e, PlatinumError) or e.status != 413 or not isinstance(e.body, dict):
        return None
    m = e.body.get("max_bytes")
    return m if isinstance(m, int) and not isinstance(m, bool) and m > 0 else None


def _sized_file_body(body: "_Bytes") -> "tuple[_Bytes, int]":
    """The body and its size in bytes, encoding a str only when it might exceed one part."""
    if isinstance(body, str):
        if len(body) * 4 <= FILE_WRITE_PART_BYTES:
            return body, len(body) * 4
        data = body.encode("utf-8")
        return data, len(data)
    return body, len(body)


def _file_parts(path: str, size: int, part_bytes: int) -> "tuple[List[str], str]":
    """Hidden files next to ``path`` for each part (same directory, so a rename stays on one
    filesystem), and the atomic join's temp path. Raises the 413 a write over the part cap
    would get."""
    n = (size + part_bytes - 1) // part_bytes
    if n > _FILE_WRITE_MAX_PARTS:
        raise PlatinumError(413, {"code": "payload_too_large", "max_bytes": part_bytes * _FILE_WRITE_MAX_PARTS},
                            f"files.write({path}): {size} bytes would take {n} parts of {part_bytes} bytes; "
                            f"the most is {_FILE_WRITE_MAX_PARTS}", code="payload_too_large")
    d = path[:path.rfind("/") + 1]
    tag = os.urandom(6).hex()
    return [f"{d}.pt-part-{tag}-{i}" for i in range(n)], f"{d}.pt-part-{tag}-all"

def _join_argv(path: str, parts: List[str], tmp: str, atomic: bool) -> List[str]:
    if atomic:
        return ["sh", "-c", _JOIN_PARTS_ATOMIC_SH, "sh", path, tmp, *parts]
    return ["sh", "-c", _JOIN_PARTS_SH, "sh", path, *parts]


def _join_failed(path: str, parts: List[str], r: Any) -> PlatinumError:
    return PlatinumError(500, {"stderr": r.stderr, "exit_code": r.exit_code},
                         f"files.write({path}): joining {len(parts)} parts failed (exit {r.exit_code}): {r.stderr[:300]}",
                         code="file_write_join_failed")


class _SandboxFiles:
    """vsock file ops — small reads/writes anywhere in the guest FS."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id
        self._sbx = sbx

    def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                               query={"path": path}, raw=True, timeout=timeout))

    def write(self, path: str, body: _Bytes, timeout: Optional[float] = None,
              *, atomic: bool = False) -> None:
        """PUT /:id/files — write ``body`` to ``path``.

        ``atomic=True`` goes to a DIFFERENT endpoint
        (``PUT /:id/files/atomic``), where the guest streams the bytes into a
        sibling temp file, fsyncs it and renames it over the destination, so a
        concurrent reader sees the whole old file or the whole new one and never
        the zero-length window a plain write opens.

        The separate endpoint IS the guarantee: a query flag would be ignored by
        a control plane that predates it, which would then do the in-place write
        and answer 200, and no later check could undo it. A missing route is a
        404, raised here as :class:`AtomicReplaceUnsupportedError`. A control
        plane that HAS the route but a sandbox whose in-VM agent predates the
        guest verb raises :class:`ConflictError` with code
        ``atomic_write_unsupported``.

        It is not the default because it swaps the inode: a symlink at ``path``
        becomes a regular file, hard links keep the old bytes, and the old
        file's ownership and mode are not inherited.
        """
        body, size = _sized_file_body(body)
        if size > FILE_WRITE_PART_BYTES:
            return self._write_in_parts(path, body, FILE_WRITE_PART_BYTES, timeout, atomic)
        try:
            self._put_once(path, body, timeout, atomic)
        except PlatinumError as e:
            # A control plane whose per-write limit is below this body says so: send it in parts of that size.
            limit = _write_limit_from(e)
            data = body.encode("utf-8") if isinstance(body, str) else body
            if limit is None or limit >= len(data):
                raise
            self._write_in_parts(path, data, limit, timeout, atomic)

    def _put_once(self, path: str, body: _Bytes, timeout: Optional[float], atomic: bool) -> None:
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files"
        if atomic:
            route += "/atomic"
        try:
            self._c.request("PUT", route, query={"path": path}, content=body, timeout=timeout)
        except NotFoundError as e:
            # The route itself is missing -> an older control plane. A genuinely
            # missing sandbox is also a 404, but carries ``sandbox_not_found``
            # and keeps its NotFoundError. Neither may read as a success.
            if atomic and e.code != "sandbox_not_found":
                raise _atomic_route_missing(route, e) from e
            raise

    def _write_in_parts(self, path: str, body: _Bytes, part_bytes: int, timeout: Optional[float],
                        atomic: bool, retried: bool = False) -> None:
        """``write()`` for a body over one request's limit: each part goes to a
        hidden file next to ``path``, up to four at a time, then one exec joins
        them and removes the parts. A plain write joins in place, so an existing
        file keeps its inode and mode (and, as with a single write, a join that
        fails part way leaves the file partly written); ``atomic`` joins into a
        temp file, flushes it and renames it over ``path``, so a failure leaves
        the old file. The first failed part stops the rest; the parts are
        removed after any failure, once nothing is still uploading."""
        data = memoryview(body.encode("utf-8") if isinstance(body, str) else body)
        parts, tmp = _file_parts(path, len(data), part_bytes)
        stop = threading.Event()

        def remove_parts() -> None:
            try:
                self._sbx.exec(["rm", "-f", "--", *parts, tmp], timeout_ms=60_000)
            except Exception:
                pass

        def put(i: int) -> None:
            if stop.is_set():
                return
            try:
                self._put_once(parts[i], bytes(data[i * part_bytes:(i + 1) * part_bytes]), timeout, False)
            except BaseException:
                stop.set()
                raise

        joined = False
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(_FILE_WRITE_PARTS_IN_FLIGHT, len(parts))) as pool:
                futures = [pool.submit(put, i) for i in range(len(parts))]
                # Every part settles before anything is removed (the pool's exit waits).
            failed = [e for e in (f.exception() for f in futures) if e is not None]
            if failed:
                limit = _write_limit_from(failed[0])
                if limit is not None and limit < part_bytes and not retried:
                    remove_parts()
                    joined = True  # cleaned up here; the retry owns its own parts
                    return self._write_in_parts(path, data.tobytes(), limit, timeout, atomic, retried=True)
                raise failed[0]
            r = self._sbx.exec(_join_argv(path, parts, tmp, atomic), timeout_ms=MAX_EXEC_TIMEOUT_MS)
            if r.exit_code != 0:
                raise _join_failed(path, parts, r)
            joined = True
        finally:
            if not joined:
                remove_parts()

    def replace_file(self, path: str, body: _Bytes, timeout: Optional[float] = None) -> None:
        """``write(path, body, atomic=True)``, named for what it guarantees.

        Not to be confused with :meth:`replace`, which is an in-place ``sed -E``
        find/replace across many files.
        """
        self.write(path, body, timeout=timeout, atomic=True)

    def delete(self, path: str, recurse: bool = False) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                        query={"path": path, "recurse": "true" if recurse else None})

    def exists(self, path: str) -> bool:
        """stat() that answers False instead of raising NotFoundError."""
        try:
            self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/stat", query={"path": path})
            return True
        except PlatinumError as e:
            if e.status == 404:
                return False
            raise

    def find(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/find — filenames under ``path`` matching a glob
        (whatever ``find -name`` accepts). Returns matched paths."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/find",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("matches") or [])

    def grep(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/grep — recursive content search. Returns one
        ``file:line:content`` string per match."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/grep",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("lines") or [])

    def replace(self, path: str, find: str, replace: str, glob: str = "*") -> dict[str, Any]:
        """POST /:id/files/replace — in-place ``sed -E`` find/replace across
        files under ``path`` (``glob`` restricts which files)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/replace",
                               json={"path": path, "find": find, "replace": replace, "glob": glob}))

    def watch(self, path: str, interval_ms: Optional[int] = None,
              max_seconds: int = 300) -> Iterator[dict[str, Any]]:
        """Generator of file-change events under ``path``. Yields dicts:
        ``{"event": "ready"|"heartbeat", "data": str}`` and
        ``{"event": "change", "data": {"ts", "type", "path"}}``. Ends after
        ``max_seconds`` (server-side); break out of the loop to stop early.

            for ev in sbx.files.watch("/workspace", max_seconds=60):
                if ev["event"] == "change":
                    print(ev["data"]["path"])
        """
        params: Dict[str, Any] = {"path": path, "max_seconds": max_seconds}
        if interval_ms is not None:
            params["interval_ms"] = interval_ms
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/watch"
        try:
            with self._c._http.stream("GET", self._c.api_url + route, params=params,
                                      timeout=max_seconds + 30.0) as r:
                if r.status_code >= 400:
                    r.read()
                    try:
                        body: Any = r.json()
                    except Exception:
                        body = r.text
                    raise _error_from_response("GET", route, r.status_code, body)
                event, data_lines = "message", []  # type: str, List[str]
                for line in r.iter_lines():
                    if line == "":
                        data = "\n".join(data_lines)
                        if event == "error":
                            raise PlatinumError(0, data, f"files.watch: {data}", "watch_error")
                        if event == "change":
                            try:
                                yield {"event": "change", "data": _json.loads(data)}
                            except ValueError:
                                pass
                        elif event in ("ready", "heartbeat"):
                            yield {"event": event, "data": data}
                        event, data_lines = "message", []
                    elif line.startswith("event:"):
                        event = line[6:].strip()
                    elif line.startswith("data:"):
                        data_lines.append(line[5:].strip())
        except httpx.TimeoutException as e:
            raise PlatinumTimeoutError(None, f"GET {route} timed out client-side") from e
        except httpx.HTTPError as e:
            raise PlatinumConnectionError(None, f"GET {route} failed: {e}") from e

    def list(self, path: str) -> list[dict[str, Any]]:
        # API returns {ok, entries?}; unwrap to the entries list (or []).
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/list", query={"path": path})
        if isinstance(r, dict) and r.get("ok") is False:
            raise PlatinumError(0, r, r.get("error") or f"files.list {path} failed")
        return cast("list[dict[str, Any]]", (r or {}).get("entries") or [])

    def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/stat", query={"path": path}))

    def mkdir(self, path: str) -> None:
        self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/mkdir", query={"path": path})


# ───────────────────────── managed processes ─────────────────────────
#
# ``exec`` SIGKILLs its process group the instant the RPC returns, so a dev
# server started that way is dead before the reply lands, and the usual dodge
# (``setsid nohup … &``) only trades that for output nobody can read and an exit
# code nobody can collect. A MANAGED process is owned by the in-VM agent's
# registry rather than by the socket that started it: start returns in
# milliseconds, the process keeps running, its output accumulates in a bounded
# ring buffer, and every read is addressed by ABSOLUTE byte offset — which is
# what makes a dropped connection recoverable instead of a hole in the log.
#
# Wire contract: docs/internal/guest-proc-protocol.md. Everything here is a thin
# typed wrapper over one REST route; the guest owns the semantics.


@dataclass
class ProcessLogs:
    """One offset-addressed read of a managed process's output.

    ``stdout``/``stderr`` are ``str`` under the default ``encoding="utf8"`` and
    ``bytes`` under ``encoding="base64"`` — the SDK decodes the transport base64
    for you, so binary output (a tarball, a UTF-16 file, a PTY control stream)
    survives byte-for-byte instead of being mangled into U+FFFD. That mangling
    is exactly what the legacy ``exec`` path does, and why this option exists.

    The WIRE is base64 either way (see ``_PROC_WIRE_ENCODING``): asking the API
    for text hands the UTF-8 decode to the control plane, which does it per
    read over a window it cut at 64 KiB — and a character straddling that cut
    comes back as two U+FFFD that no client can undo. Decoding here means the
    SDK is never the layer that mangled it, and ``encoding="base64"`` plus the
    returned offsets lets a caller stitch a cut character back together.

    ``stdout_offset``/``stderr_offset`` are the absolute byte counts to hand
    back on the next call to continue at precisely the next byte.

    ``*_dropped`` IS A HOLE, not a statistic: non-zero means the guest's ring
    buffer evicted that many bytes before this read reached them, so the data
    below starts at ``offset + dropped``. Surface it rather than concatenating
    across the gap — a log that silently omits a window never existed.
    """

    stdout: Union[str, bytes]
    stderr: Union[str, bytes]
    stdout_offset: int
    stderr_offset: int
    stdout_dropped: int
    stderr_dropped: int
    running: bool
    # True only after the process exited and both output pumps reached EOF.
    drained: Optional[bool] = None
    exit_code: Optional[int] = None
    # WHICH signal killed the process — the wire's ``signal``, renamed here
    # because ``Process.signal()`` is the method that SENDS one and this is the
    # one that came back. None unless the process was signal-terminated: see
    # _exit_signal for why absent and 0 are the same answer, and why
    # ``exit_signal is not None`` is the only way to tell a SIGTERM apart from a
    # program that deliberately called ``exit(143)``.
    exit_signal: Optional[int] = None
    encoding: str = "utf8"
    # The PROCESS hit its own deadline and was killed. Distinct from a wait that
    # timed out (``Process.wait``), which says nothing about the process.
    timed_out: Optional[bool] = None


@dataclass
class ProcessEvent:
    """One frame from :meth:`Process.stream`.

    ``type`` is ``stdout`` | ``stderr`` | ``exit`` | ``reconnect``. For the two
    output types, ``data`` carries the chunk (``str``, or ``bytes`` when the
    stream was opened with ``encoding="base64"``), ``offset`` is the absolute
    offset of the byte AFTER it — hand it to ``logs(stdout_offset=…)`` to resume
    with no gap and no duplicate — and ``dropped`` is non-zero when the ring
    buffer evicted bytes before this chunk, i.e. the chunk does NOT continue the
    previous one.

    ``exit`` is the ONLY terminal event: the process finished and its buffers
    were drained, and the iterator returns after it.

    ``reconnect`` is the SDK announcing that it lost the connection (or that the
    server hit its per-connection duration cap, ``reason="max_duration"``) and
    is resuming from ``stdout_offset``/``stderr_offset``. No byte is lost or
    repeated across it — the resume asks for exactly the next byte — and it is
    surfaced rather than silent because an invisible reconnect makes a hole in a
    log indistinguishable from a quiet process. ``attempt`` is 0 for a
    continuation that cost no retry budget (the duration cap) and 1, 2, 3… for
    consecutive genuine failures.

    On an ``exit`` frame, ``exit_signal`` is the signal that killed the process
    and is set ONLY for a signal death. It is what lets a tail report "SIGTERM"
    instead of "143" — and, more to the point, tell that death apart from a
    program that deliberately called ``exit(143)``, which reports the identical
    ``exit_code``. (The API's ``exit`` frame does not carry it yet, so a stream
    that ends is still one ``refresh()`` away from knowing how — the field is
    read here so that stops being true without an SDK release.)

    The server's own ``end`` frame never reaches the caller: it means "this
    CONNECTION is over", not "this process is over", and treating it as terminal
    is what used to stop a tail dead every 30 minutes.
    """

    type: str
    data: Union[str, bytes] = ""
    encoding: str = "utf8"
    offset: int = 0
    dropped: int = 0
    exit_code: Optional[int] = None
    #: ``exit`` only: WHICH signal ended it, None when nothing did — see
    #: _exit_signal for why absent and 0 are one answer.
    exit_signal: Optional[int] = None
    timed_out: Optional[bool] = None
    reason: Optional[str] = None
    stdout_offset: Optional[int] = None
    stderr_offset: Optional[int] = None
    #: ``reconnect`` only: consecutive failed resumes so far (0 = a continuation).
    attempt: int = 0


def _proc_start_body(cmd: Union[str, List[str]], cwd: Optional[str],
                     env: Optional[Dict[str, str]], pty: Optional[bool],
                     cols: Optional[int], rows: Optional[int],
                     timeout_ms: Optional[int]) -> Dict[str, Any]:
    """Body for POST /processes, with every unset option ABSENT.

    _compact rather than a dict literal on purpose: the API validates these with
    schemas that reject an explicit null, and this SDK has shipped that bug
    before (a None serialized into the body 400'd the whole call). An omitted
    key also leaves the guest's own documented default in charge — cwd ``/``,
    group-signalling on, no timeout — instead of the SDK quietly re-declaring
    it here and drifting from the guest on the next protocol revision.
    """
    return _compact({"cmd": cmd, "cwd": cwd, "env": env, "pty": pty,
                     "cols": cols, "rows": rows, "timeout_ms": timeout_ms})


def _proc_stdin_body(data: _Bytes, close: bool) -> Dict[str, Any]:
    """Body for POST /processes/:handle/stdin.

    ``str`` goes as text and ``bytes`` as base64, because stdin is text 99% of
    the time and base64ing ``"yes\\n"`` is a papercut — while the other 1% (a
    tarball piped in, a ^C in a PTY) is not valid UTF-8 and would be corrupted
    by the text path. The caller's Python type picks the right one, so neither
    case needs a flag.
    """
    if isinstance(data, (bytes, bytearray)):
        return {"data": base64.b64encode(bytes(data)).decode(), "encoding": "base64",
                "close": close}
    return {"data": data, "encoding": "utf8", "close": close}


def _decode_proc_payload(data: Any, encoding: str) -> Union[str, bytes]:
    """base64 → exact bytes; anything else stays the string the API sent."""
    if not isinstance(data, str):
        return ""
    if encoding == "base64":
        return base64.b64decode(data)
    return data


# What ``logs()`` and ``stream()`` ask the API for, ALWAYS — regardless of what
# the caller asked to be handed back.
#
# The alternative (``encoding=utf8``) makes the control plane run
# ``Buffer.toString('utf8')`` over whatever it happens to hold at that instant:
# one 100ms stream poll, or one 64 KiB ``/logs`` window. A multi-byte character
# whose bytes straddle that boundary is decoded in halves and arrives as TWO
# U+FFFD — the bytes are gone by the time the JSON is written, so no amount of
# care on this side can put the character back. Every non-ASCII log (a Chinese
# build log, an emoji in a test runner's output, a box-drawing progress bar)
# hits it eventually, and it looks like a random corruption rather than a
# boundary bug.
#
# Base64 moves the decode to this side of the wire, where the bytes are exact
# and an incremental decoder can HOLD a split character's leading bytes until
# the chunk that completes it arrives. The user-facing default is still ``str``;
# only the transport changed.
_PROC_WIRE_ENCODING = "base64"


def _proc_text(data: Union[str, bytes]) -> str:
    """Whole-payload UTF-8 decode for a one-shot read (``logs()``).

    ``errors="replace"`` because process output is arbitrary: a genuinely
    invalid byte has no character to become. A character cut by the read's own
    ``limit`` lands on the same path — there is no "next chunk" in a one-shot
    read to complete it — which is why ``logs(encoding="base64")`` exists and
    why ``stream()`` uses the incremental decoder below instead.
    """
    return data if isinstance(data, str) else data.decode("utf-8", "replace")


def _proc_bytes(data: Union[str, bytes]) -> bytes:
    """The other direction: a control plane that answered in text (old, or a
    proxy that rewrote the query) still owes a ``bytes`` caller bytes."""
    return data.encode("utf-8", "surrogatepass") if isinstance(data, str) else data


class _ProcChunkDecoder:
    """Turns ``stream()``'s wire chunks into what the CALLER asked for.

    One incremental decoder per stream, carried ACROSS reconnects on purpose: a
    resume asks for exactly the next byte, so a character split over the seam of
    a dropped connection or the server's 30-minute cap still reassembles. The
    decoders are reset only where bytes are genuinely GONE (``dropped``),
    because feeding a decoder the far side of a hole corrupts the first
    character after it — the held bytes there belong to a character whose tail
    the ring buffer evicted, and they are dropped with it.

    In ``bytes`` mode (``encoding="base64"``) nothing is held: the caller wanted
    the exact bytes and gets each chunk as it lands.
    """

    def __init__(self, text: bool = True):
        self._text = text
        self._dec: Dict[str, Any] = {}

    def _decoder(self, stream: str) -> Any:
        dec = self._dec.get(stream)
        if dec is None:
            dec = codecs.getincrementaldecoder("utf-8")("replace")
            self._dec[stream] = dec
        return dec

    def chunk(self, stream: str, data: Union[str, bytes], dropped: int) -> Union[str, bytes]:
        if not self._text:
            return _proc_bytes(data)
        if dropped:
            self._dec.pop(stream, None)
        # A frame that came back as text (an old control plane, a proxy that
        # dropped our encoding= query) is already decoded — and already mangled
        # if it was cut. Passing it through is the best that is left; feeding a
        # str to the byte decoder would be a TypeError on a path that only ever
        # runs against something unusual.
        if isinstance(data, str):
            return data
        return cast(str, self._decoder(stream).decode(data))


def _exit_signal(raw: Any) -> Optional[int]:
    """The wire's ``signal`` — which signal ended the process — or None.

    Renamed to ``exit_signal`` everywhere it lands, because ``Process.signal()``
    is the method that SENDS a signal and an attribute of that name would shadow
    it on every handle. This one is an outcome, never a request.

    A MISSING field and a literal 0 both become None. The guest omits ``signal``
    unless the process was signal-terminated, and 0 is not a signal a process can
    be killed by, so absent and 0 are the same answer — folding them into one
    value is what makes ``exit_signal is not None`` an honest "was it killed?".

    It exists so a caller need not reverse the 128+N arithmetic in ``exit_code``
    — but the reason it has to exist is that the arithmetic is AMBIGUOUS: a
    process killed by SIGTERM and one that called ``exit(143)`` both report
    ``exit_code == 143``, and only this field separates them.
    """
    # bool first: True is an int in Python, and a proxy that coerced the field
    # would otherwise be read as "killed by signal 1" (SIGHUP).
    if isinstance(raw, bool) or not isinstance(raw, int):
        return None
    return raw or None


def _to_process_logs(raw: Any, text: bool = True) -> ProcessLogs:
    r = raw if isinstance(raw, dict) else {}
    # Trust the reply's own `encoding` rather than what we asked for: it is what
    # the payload was actually encoded with, and an old/proxied control plane
    # that answered in text must not have its bytes run through b64decode.
    wire = "base64" if r.get("encoding") == "base64" else "utf8"
    # …and `encoding` on the dataclass describes what the CALLER is holding,
    # which is now a different question from what came over the wire.
    encoding = "utf8" if text else "base64"
    out = _decode_proc_payload(r.get("stdout"), wire)
    err = _decode_proc_payload(r.get("stderr"), wire)
    return ProcessLogs(
        stdout=_proc_text(out) if text else _proc_bytes(out),
        stderr=_proc_text(err) if text else _proc_bytes(err),
        stdout_offset=int(r.get("stdout_offset") or 0),
        stderr_offset=int(r.get("stderr_offset") or 0),
        stdout_dropped=int(r.get("stdout_dropped") or 0),
        stderr_dropped=int(r.get("stderr_dropped") or 0),
        running=r.get("running") is True,
        drained=r.get("drained") if isinstance(r.get("drained"), bool) else None,
        # exit_code is meaningless while the process runs (the guest sends 0),
        # so it is None there rather than a zero a caller would read as success.
        exit_code=None if r.get("running") is True else int(r.get("exit_code") or 0),
        exit_signal=None if r.get("running") is True else _exit_signal(r.get("signal")),
        encoding=encoding,
        timed_out=r.get("timed_out") if isinstance(r.get("timed_out"), bool) else None,
    )


class _SSEFrames:
    """Line-at-a-time SSE reassembler, shared by the sync and async streams.

    Kept as a fed object rather than a generator because the two clients read
    their lines through different call shapes (``iter_lines`` vs
    ``aiter_lines``) and duplicating the framing is how the two halves start
    disagreeing about, say, whether a keepalive comment is an event.
    """

    def __init__(self) -> None:
        self.event = "message"
        self.data: List[str] = []

    def feed(self, line: str) -> Optional[Tuple[str, str]]:
        """Returns a complete ``(event, data)`` frame, or None for a line that
        did not finish one. ``: keepalive`` comments dissolve into None: they
        exist to keep proxies from reaping an idle connection, and a caller must
        never have to filter them out of its own loop."""
        if line == "":
            frame = (self.event, "\n".join(self.data))
            self.event, self.data = "message", []
            return frame if frame[0] != "message" or frame[1] else None
        if line.startswith("event:"):
            self.event = line[6:].strip()
        elif line.startswith("data:"):
            self.data.append(line[5:].strip())
        return None


def _to_process_event(event: str, data: str) -> Optional[ProcessEvent]:
    """Turn one SSE frame into a ProcessEvent, or None for a frame with nothing
    for the caller in it (a keepalive, a malformed payload).

    ``error`` is deliberately NOT mapped here: it is not an event for the
    caller's loop but a failure, raised by _ProcStreamer.on_frame."""
    if event not in ("stdout", "stderr", "exit", "end"):
        return None
    try:
        payload = _json.loads(data)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    if event in ("stdout", "stderr"):
        # Same rule as _to_process_logs: the frame states its own encoding.
        encoding = "base64" if payload.get("encoding") == "base64" else "utf8"
        return ProcessEvent(
            type=event, data=_decode_proc_payload(payload.get("data"), encoding),
            encoding=encoding, offset=int(payload.get("offset") or 0),
            dropped=int(payload.get("dropped") or 0))
    return ProcessEvent(
        type=event,
        exit_code=payload.get("exit_code") if isinstance(payload.get("exit_code"), int) else None,
        exit_signal=_exit_signal(payload.get("signal")),
        timed_out=payload.get("timed_out") if isinstance(payload.get("timed_out"), bool) else None,
        reason=payload.get("reason") if isinstance(payload.get("reason"), str) else None,
        stdout_offset=payload.get("stdout_offset") if isinstance(payload.get("stdout_offset"), int) else None,
        stderr_offset=payload.get("stderr_offset") if isinstance(payload.get("stderr_offset"), int) else None,
    )


def _sse_error_frame(event: str, data: str) -> Optional[str]:
    """The control plane's ``error`` frame, as a message — None for every other
    frame. Split out from _to_process_event because the stream loops raise it
    rather than hand it to the caller."""
    if event != "error":
        return None
    try:
        payload = _json.loads(data)
    except ValueError:
        return data or "the process stream failed"
    if isinstance(payload, dict) and isinstance(payload.get("error"), str):
        return cast(str, payload["error"])
    return data or "the process stream failed"


def _apply_proc_record(proc: Any, raw: Any) -> None:
    """Copy one ManagedProc record onto a Process handle.

    Shared by the sync and async handles so the two can never disagree about
    what a record means — in particular about ``exit_code``, which the guest
    always sends and which is MEANINGLESS while ``running`` is true. Handing
    back the guest's placeholder 0 there would read as "finished, success" to
    every caller that checks the code without checking ``running`` first, so it
    is None until the process has actually exited.
    """
    r = raw if isinstance(raw, dict) else {}
    if isinstance(r.get("handle"), str):
        proc.handle = r["handle"]
    if isinstance(r.get("pid"), int):
        proc.pid = r["pid"]
    if isinstance(r.get("cmd"), list):
        proc.cmd = _str_list(r["cmd"])
    if isinstance(r.get("pty"), bool):
        proc.pty = r["pty"]
    if isinstance(r.get("running"), bool):
        proc.running = r["running"]
        proc.exit_code = None if r["running"] else int(r.get("exit_code") or 0)
        # Assigned in the same breath as exit_code, and always — a record that
        # says the process is running, or one for a normal exit, has to CLEAR a
        # signal an earlier record left on the handle, or a refreshed handle
        # would keep reporting a kill that is no longer what happened.
        proc.exit_signal = None if r["running"] else _exit_signal(r.get("signal"))
    if isinstance(r.get("started_at"), int):
        proc.started_at = r["started_at"]
    if isinstance(r.get("exited_at"), int):
        proc.exited_at = r["exited_at"] or None
    if isinstance(r.get("timed_out"), bool):
        proc.timed_out = r["timed_out"]
    if isinstance(r.get("stdout_len"), int):
        proc.stdout_len = r["stdout_len"]
    if isinstance(r.get("stderr_len"), int):
        proc.stderr_len = r["stderr_len"]
    # Present only on a GET that carried ?wait_ms=. Named apart from the
    # record's own `timed_out` on purpose: this one says the WAIT gave up and
    # the process is still running, and fusing the two would let a caller
    # conclude a healthy long build had been killed.
    if isinstance(r.get("wait_timed_out"), bool):
        proc.wait_timed_out = r["wait_timed_out"]


def _normalize_proc_cmd(cmd: Union[str, List[str]]) -> List[str]:
    """The argv the guest will actually run — a plain string is wrapped in
    ``sh -c`` by the API, so mirror that here rather than letting the handle
    report a ``cmd`` that differs from what ``process.list()`` comes back with."""
    return ["sh", "-c", cmd] if isinstance(cmd, str) else list(cmd)


# Client-side reconnect budget for stream(), the same as the TS SDK's
# (STREAM_RECONNECTS, with the same reset rule). Five is enough to ride out a
# resume rebinding the guest's vsock listener or a proxy dropping an idle
# connection, and small enough that a genuinely dead guest surfaces in seconds
# instead of retrying forever. The budget RESETS whenever a connection produced
# at least one event, so a long build is never capped at five reconnects total.
_PROC_STREAM_RECONNECTS = 5
_PROC_STREAM_BACKOFF_MAX = 2.0
# How long a connection has to have lived for its `end` frame to be believable
# as the server's 30-minute duration cap. An `end` that comes back INSTANTLY is
# not a capped connection, it is something upstream closing us (a misconfigured
# cap, a proxy synthesizing the frame) — and since a real cap is a continuation
# that costs no retry budget, believing that one would turn a tail into an
# unthrottled request loop that never gives up. Below this, it is charged to the
# budget like any other failed connection.
_PROC_STREAM_MIN_CAP_SECONDS = 1.0


class _ProcStreamer:
    """Every decision ``stream()`` makes, with none of the I/O.

    The sync and async loops differ only in ``with`` vs ``async with``,
    ``iter_lines`` vs ``aiter_lines`` and which sleep they call. Everything that
    is a RULE — what the wire encoding is, which events are terminal, when a
    reconnect costs retry budget, where the offsets come from — lives here, so
    the two halves cannot drift on the question this class exists to answer: the
    server's ``end`` frame means "this CONNECTION is over", never "this process
    is over".
    """

    def __init__(self, encoding: str = "utf8", max_seconds: int = 1800,
                 max_reconnects: int = _PROC_STREAM_RECONNECTS,
                 stdout_offset: int = 0, stderr_offset: int = 0):
        self.stdout_offset = max(0, int(stdout_offset))
        self.stderr_offset = max(0, int(stderr_offset))
        self.max_seconds = max_seconds
        self.max_reconnects = max_reconnects
        self._decoder = _ProcChunkDecoder(text=encoding != "base64")
        self._attempts = 0
        self._progressed = False
        self._capped = False
        self._error: Optional[str] = None
        self._opened_at = 0.0

    @property
    def params(self) -> Dict[str, Any]:
        """Query for the next connection — always at the offsets already seen,
        so a resume asks for exactly the next byte."""
        return {"encoding": _PROC_WIRE_ENCODING, "max_seconds": self.max_seconds,
                "stdout_offset": self.stdout_offset, "stderr_offset": self.stderr_offset}

    def opened(self) -> None:
        """A connection just opened; per-connection state starts over."""
        self._progressed = False
        self._capped = False
        self._error = None
        self._opened_at = time.monotonic()

    def on_frame(self, frame: Tuple[str, str]) -> Tuple[str, Optional[ProcessEvent]]:
        """One SSE frame → what the loop should do with it:

        ``skip``   nothing for the caller (a keepalive, a malformed payload);
        ``yield``  hand this event over and keep reading;
        ``final``  hand this event over and RETURN — the process exited;
        ``break``  this connection is finished (capped); the loop resumes from
                   the offsets.

        A server ``error`` frame raises PlatinumError ``process_stream_error``,
        as in the TS SDK: the control plane already retried its guest before
        saying so, and the caller's tail is now incomplete.
        """
        err = _sse_error_frame(*frame)
        if err is not None:
            raise PlatinumError(0, {"error": err}, f"process stream failed: {err}", "process_stream_error")
        ev = _to_process_event(*frame)
        if ev is None:
            return ("skip", None)
        if ev.type in ("stdout", "stderr"):
            # `progressed` is "this connection DELIVERED something", which is
            # what clears the retry budget and what makes a duration cap
            # believable. An `end` frame is not delivery — counting it would let
            # a server that caps instantly and empty loop here forever, since a
            # cap costs no budget.
            self._progressed = True
            ev.data = self._decoder.chunk(ev.type, ev.data, ev.dropped)
            ev.encoding = "base64" if isinstance(ev.data, bytes) else "utf8"
            if ev.type == "stdout":
                self.stdout_offset = ev.offset or self.stdout_offset
            else:
                self.stderr_offset = ev.offset or self.stderr_offset
            return ("yield", ev)
        self._take_offsets(ev)
        if ev.type == "exit":
            self._progressed = True
            return ("final", ev)
        # `end`: the server's per-connection duration cap. Swallowed here — the
        # caller sees the `reconnect` this turns into, not a terminal event.
        self._capped = True
        return ("break", None)

    def transport_error(self, e: BaseException) -> None:
        """The socket died. Same meaning as an `error` frame to this loop:
        reopen at the offsets already reached."""
        self._error = f"{e.__class__.__name__}: {e}"

    def closed(self, route: str) -> Tuple[ProcessEvent, float]:
        """The connection is gone. Returns the ``reconnect`` event to yield and
        how long to wait first — or raises once the budget is spent.

        A capped connection is a CONTINUATION, not a failure, and spends no
        budget: a stream that runs for days crosses the 30-minute cap dozens of
        times and must not be abandoned for it. Only genuine drops count, and
        any connection that delivered events clears the count, so a stream that
        flaps for hours while still producing output is never given up on.
        """
        elapsed = time.monotonic() - self._opened_at
        capped_ok = self._capped and (self._progressed or elapsed >= _PROC_STREAM_MIN_CAP_SECONDS)
        if self._progressed or capped_ok:
            self._attempts = 0
        else:
            self._attempts += 1
        if self._attempts > self.max_reconnects:
            # `_error` is None when the socket simply ended with no terminal
            # event and no error frame — say that, rather than printing "None"
            # at the one moment the caller is trying to find out what happened.
            why = self._error or ("the server capped the connection with no output"
                                  if self._capped else
                                  "the stream ended without an exit event")
            raise PlatinumConnectionError(
                None, f"GET {route} kept dropping ({self.max_reconnects} reconnects from "
                      f"stdout_offset={self.stdout_offset}): {why}")
        # Back off ONLY after a connection that produced nothing. A stream that
        # delivered output and then dropped is resumed immediately — the caller
        # is mid-build and a fixed nap there is latency for nothing — while a
        # connection that fails empty is exponentially spaced, capped: a guest
        # rebinding its vsock listener is back within a second, and a guest that
        # is gone must not be hammered.
        if self._attempts:
            delay = min(0.25 * (2 ** self._attempts), _PROC_STREAM_BACKOFF_MAX)
        else:
            # The one case where a no-budget continuation still naps: a cap that
            # came back too fast to be real, on a connection that did produce
            # output (so it is not charged above). Throttled rather than trusted.
            delay = 0.25 if self._capped and elapsed < _PROC_STREAM_MIN_CAP_SECONDS else 0.0
        return (ProcessEvent(
            type="reconnect", attempt=self._attempts,
            reason="max_duration" if self._capped else (self._error or "disconnected"),
            stdout_offset=self.stdout_offset, stderr_offset=self.stderr_offset), delay)

    def _take_offsets(self, ev: ProcessEvent) -> None:
        """`exit` and `end` both carry the authoritative offsets — take them
        before resuming, since they account for bytes the chunk events never
        covered (a stream the caller opened at a non-zero offset, a drain)."""
        if ev.stdout_offset is not None:
            self.stdout_offset = ev.stdout_offset
        if ev.stderr_offset is not None:
            self.stderr_offset = ev.stderr_offset


class Process:
    """Handle on one managed process. Obtained from ``sandbox.process.start()``,
    ``.get(handle)`` or ``.list()`` — never constructed directly.

    The fields are a snapshot taken when the handle was built; ``refresh()`` and
    ``wait()`` update them in place, the other methods do not.
    """

    def __init__(self, client: "Platinum", sandbox_id: str, raw: Any, *,
                 cmd: Optional[List[str]] = None):
        self._c = client
        self._sbx = sandbox_id
        self.handle: str = ""
        self.pid: int = 0
        #: argv as the guest runs it (a string command shows up ``sh -c``-wrapped).
        self.cmd: List[str] = cmd or []
        self.pty: bool = False
        #: A freshly started process is running until told otherwise — the create
        #: reply carries only handle/pid/pty, and reporting `running=False` there
        #: would make `if not p.running` true for every process ever started.
        self.running: bool = True
        #: None while running: the guest's record carries a placeholder 0 there.
        self.exit_code: Optional[int] = None
        #: WHICH signal killed it, None unless one did. Named apart from the
        #: ``signal()`` METHOD below, which sends one — this is the answer, not
        #: the request. It is the only way to tell a SIGTERM (``exit_code`` 143,
        #: ``exit_signal`` 15) from a program that called ``exit(143)`` itself
        #: (``exit_code`` 143, ``exit_signal`` None).
        self.exit_signal: Optional[int] = None
        self.started_at: Optional[int] = None
        self.exited_at: Optional[int] = None
        #: The PROCESS hit its own ``timeout_ms`` deadline and was SIGKILLed.
        self.timed_out: bool = False
        self.stdout_len: int = 0
        self.stderr_len: int = 0
        #: Set by ``wait()`` — the WAIT expired, the process is still running.
        self.wait_timed_out: Optional[bool] = None
        _apply_proc_record(self, raw)

    def __repr__(self) -> str:
        # A signalled process reads as `killed(SIGTERM)` rather than
        # `exited(143)`: the code alone is the ambiguous half of the answer.
        state = ("running" if self.running
                 else f"killed(signal {self.exit_signal})" if self.exit_signal is not None
                 else f"exited({self.exit_code})")
        return f"<Process {self.handle} pid={self.pid} {state}>"

    @property
    def _route(self) -> str:
        return f"/v1/sandboxes/{_resource_id_segment(self._sbx, 'sandbox id')}/processes/{_resource_id_segment(self.handle, 'process handle')}"

    def refresh(self) -> "Process":
        """GET the record and update this handle in place.

        Works for the whole retention window after exit (default 600s), so a
        client that was offline when the process finished still collects the
        exit code here instead of a 404.
        """
        _apply_proc_record(self, self._c.request("GET", self._route))
        return self

    def wait(self, timeout_ms: int = 300_000) -> "Process":
        """Block until the process exits, then return this handle (updated).

        The wait happens SERVER-side — one held request rather than a client
        poll loop, which at any sane interval is both slower to notice the exit
        and more vsock traffic. One wait is capped at 55s to stay below the
        control plane's 60s HTTP edge, so a longer ``timeout_ms`` is spent as
        consecutive 55s waits here; that is invisible to the caller except
        that ``wait(timeout_ms=3_600_000)`` works.

        Raises ``PlatinumTimeoutError`` when the budget expires — the process is
        left running, exactly as it was.
        """
        deadline = time.time() + timeout_ms / 1000.0
        while True:
            slice_ms = max(0, min(int((deadline - time.time()) * 1000), 55_000))
            _apply_proc_record(self, self._c.request(
                "GET", self._route, query={"wait_ms": slice_ms},
                timeout=slice_ms / 1000.0 + 10.0))
            if not self.running:
                return self
            if time.time() >= deadline:
                raise PlatinumTimeoutError(
                    None, f"process {self.handle} still running after {timeout_ms}ms "
                          f"(it was NOT killed — signal() or kill() to stop it)",
                    "process_wait_timeout")

    def logs(self, stdout_offset: int = 0, stderr_offset: int = 0,
             limit: Optional[int] = None, encoding: str = "utf8") -> ProcessLogs:
        """Read output from an absolute byte offset.

        Offsets are byte counts since the process started, NOT positions in a
        buffer: pass back the ``stdout_offset``/``stderr_offset`` you were given
        and the next read continues at exactly the next byte. ``0`` replays
        whatever the ring buffer still holds.

        ``encoding="base64"`` returns ``bytes`` decoded from the wire instead of
        ``str`` — use it for anything that is not text, since UTF-8 decoding
        replaces every invalid sequence with U+FFFD. It is also the only way to
        recover a character the read's own ``limit`` cut in half: the bytes are
        exact here, so the next read at ``stdout_offset`` completes it.

        Check ``stdout_dropped``/``stderr_dropped``: non-zero means the ring
        evicted bytes before this read reached them.
        """
        return _to_process_logs(self._c.request(
            "GET", f"{self._route}/logs",
            # base64 on the wire whatever the caller asked for — see
            # _PROC_WIRE_ENCODING for the U+FFFD this avoids.
            query=_compact({"stdout_offset": stdout_offset, "stderr_offset": stderr_offset,
                            "limit": limit, "encoding": _PROC_WIRE_ENCODING})),
            text=encoding != "base64")

    def stream(self, stdout_offset: int = 0, stderr_offset: int = 0,
               encoding: str = "utf8", max_seconds: int = 1800,
               max_reconnects: int = _PROC_STREAM_RECONNECTS) -> Iterator[ProcessEvent]:
        """Follow the output live, yielding :class:`ProcessEvent` frames::

            for chunk in p.stream():
                if chunk.type in ("stdout", "stderr"):
                    print(chunk.data, end="")

        The generator ends on ``exit`` — the process finished and its buffers
        were drained — and on nothing else. In particular the server's own
        30-minute per-connection cap is NOT the end of the stream: it arrives as
        a ``reconnect`` event with ``reason="max_duration"`` and the loop opens
        the next connection at the offsets it already has, so tailing a build
        that runs for four hours is one ``for`` loop, not the caller's own
        restart logic.

        A DROPPED CONNECTION IS NOT A LOST LOG. Because every chunk carries its
        absolute end offset, the loop reconnects at the last offset it saw, so
        the caller gets each byte exactly once across the break instead of a
        replayed or missing window. That covers a transport error, a stream
        that ends without a terminal event (a proxy hang-up), and the control
        plane's own ``error`` frame — which it emits when it loses contact with
        the guest, e.g. while a resume rebinds the vsock listener. Only those
        genuine failures spend ``max_reconnects``; the budget resets after any
        connection that produced events, and a 4xx (a sandbox that stopped, an
        agent too old for managed processes) is raised immediately rather than
        retried.

        Text chunks are decoded HERE, from base64, by a decoder carried across
        reconnects — a multi-byte character split by a poll boundary, a chunk
        boundary or a reconnect arrives whole rather than as two U+FFFD. Pass
        ``encoding="base64"`` for exact ``bytes`` instead.

        Breaking out of the loop closes the connection on the way out, which
        matters: an abandoned stream is a poll against the guest every 100ms for
        as long as the process lives.
        """
        route = f"{self._route}/stream"
        st = _ProcStreamer(encoding, max_seconds, max_reconnects, stdout_offset, stderr_offset)
        while True:
            st.opened()
            try:
                with self._c._http.stream("GET", self._c.api_url + route, params=st.params,
                                          timeout=max_seconds + 30.0) as r:
                    if r.status_code >= 400:
                        r.read()
                        try:
                            body: Any = r.json()
                        except Exception:
                            body = r.text
                        raise _error_from_response("GET", route, r.status_code, body)
                    frames = _SSEFrames()
                    stop = False
                    for line in r.iter_lines():
                        frame = frames.feed(line)
                        if frame is None:
                            continue
                        action, ev = st.on_frame(frame)
                        if action == "skip":
                            continue
                        if action == "break":
                            break
                        yield cast(ProcessEvent, ev)
                        if action == "final":
                            stop = True
                            break
                    if stop:
                        return
            # Every transport failure is one class here (TimeoutException is
            # itself an HTTPError) because they all mean the same thing to this
            # loop: the socket is gone, reopen it at the offset we reached.
            except httpx.HTTPError as e:
                st.transport_error(e)
            resume, delay = st.closed(route)
            yield resume
            if delay:
                time.sleep(delay)

    def stdin(self, data: _Bytes, close: bool = False) -> int:
        """Write to the process's stdin; returns the number of bytes written.

        ``str`` is sent as text, ``bytes`` as base64 (exact). In PTY mode the
        bytes reach the PTY master, so this is also how keystrokes and control
        characters are delivered. ``close=True`` closes the pipe AFTER the
        write, which is the only way an EOF-terminated reader (``sort``, a REPL
        fed a script) ever finishes.
        """
        r = self._c.request("POST", f"{self._route}/stdin", json=_proc_stdin_body(data, close))
        return int((r or {}).get("written") or 0)

    def close_stdin(self) -> None:
        """Send EOF without writing anything — ``stdin(b"", close=True)``."""
        self.stdin(b"", close=True)

    def signal(self, signal: Union[int, str], group: Optional[bool] = None) -> None:
        """Signal the process by number (``15``) or name (``"SIGTERM"``/``"TERM"``).

        ``group`` is left unset by default so the guest's own default (the whole
        process group) applies — signalling only the direct child leaves a
        shell's real work running and reparented to PID 1. Pass ``group=False``
        to target just the child.
        """
        self._c.request("POST", f"{self._route}/signal",
                        json=_compact({"signal": signal, "group": group}))

    def kill(self) -> None:
        """SIGKILL the process group. The RECORD is retained, so the final logs
        and the exit code are still readable afterwards — which is what makes
        this safe to call when you are not sure it already finished. Idempotent.
        """
        self._c.request("DELETE", self._route)

    def resize(self, cols: int, rows: int) -> None:
        """Resize the PTY. PTY-mode processes only (409 ``not_a_pty`` otherwise)."""
        self._c.request("POST", f"{self._route}/resize", json={"cols": cols, "rows": rows})


class _SandboxProcesses:
    """Long-running processes that outlive the call that started them —
    ``sandbox.process``.

        p = sbx.process.start(["python", "-m", "http.server", "8000"])
        for chunk in p.stream():
            ...
        p.signal("SIGTERM")

    Requires an in-VM agent that implements the managed-process verbs; an older
    guest answers 409 ``managed_procs_unsupported`` (rebuild the template).
    ``exec`` is unaffected on such a box.
    """

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def start(self, cmd: Union[str, List[str]], cwd: Optional[str] = None,
              env: Optional[Dict[str, str]] = None, pty: Optional[bool] = None,
              cols: Optional[int] = None, rows: Optional[int] = None,
              timeout_ms: Optional[int] = None) -> Process:
        """Start a process and return immediately with a handle on it.

        ``cmd`` is argv (``["python", "-m", "http.server"]``, direct execve) or
        a plain string (wrapped in ``sh -c`` by the API). ``env`` is merged over
        the sandbox's own create-time env vars, so a value set here wins.

        ``pty=True`` allocates a PTY, which inherently MERGES the streams: all
        output then arrives on stdout and stderr stays empty. ``timeout_ms``
        arms a guest-side deadline (0/omitted = none), after which the process
        group is SIGKILLed and the record is marked ``timed_out`` — it stays
        readable, so the kill is never silent.
        """
        r = self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes",
                            json=_proc_start_body(cmd, cwd, env, pty, cols, rows, timeout_ms))
        return Process(self._c, self._id, r, cmd=_normalize_proc_cmd(cmd))

    # Annotated with typing.List, not the builtin: `list` is shadowed by the
    # list() method below in this class body (same reason as _Sandboxes.children).
    def list(self) -> List[Process]:
        """Every record the guest's registry holds, INCLUDING processes that
        already exited but are still inside the retention window (default 600s).
        That inclusion is the point: a client that was offline when a process
        finished still finds its exit code and final logs here."""
        r = self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes")
        procs = (r or {}).get("procs") or []
        return [Process(self._c, self._id, p) for p in procs]

    def get(self, handle: str) -> Process:
        """One record by handle. Raises ``NotFoundError`` once the retention
        window has passed (or if the VM was stopped after it started — handles
        are unique per agent boot)."""
        return Process(self._c, self._id, self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes/{_resource_id_segment(handle, 'process handle')}"))


class _SandboxSecrets:
    """Org secrets attached to THIS sandbox — the wiring on one box, as opposed
    to ``client.secrets`` (the org's credential inventory). Both are live and
    neither replaces the other: ``client.secrets.bind``/``.unbind`` are keyed
    on a binding id; these three are keyed on the alias you chose."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def list(self) -> dict[str, Any]:
        """GET /:id/secrets — what this box can spend, and whether it is live
        yet. Descriptors only: no value, no placeholder, not even a redaction
        marker standing in for one. Readable with a ``sandbox:<id>`` key, so an
        agent INSIDE the box can find out whether its credential is armed and
        for which host, rather than debugging a 503 with no information.

            s = sbx.secrets.list()
            if s["state"] != "armed": ...   # "arming" -> retry; "unavailable" -> fix something
        """
        return _to_sandbox_secrets(self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets"))

    def set(self, secrets: List[Any]) -> dict[str, Any]:
        """PUT /:id/secrets — make the attached set be EXACTLY this.

        Declarative, so re-sending an unchanged set is genuinely a no-op: the
        diff is computed on (secret, alias, header) server-side, in one
        transaction, and an entry that did not change keeps its row rather
        than being re-minted — which would disarm and re-arm every credential
        on the box on every deploy. ``set([])`` detaches everything.

            sbx.secrets.set(["search-api", {"secret": "openai", "header": "authorization"}])

        Needs ``secrets:use``; a ``sandbox:<id>`` key cannot call this, which
        is what stops a box arming itself.
        """
        body = {"secrets": [_serialize_secret_attach(e) for e in secrets]}
        return _to_sandbox_secrets(self._c.request(
            "PUT", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets", json=body))

    def detach(self, alias: str) -> dict[str, Any]:
        """DELETE /:id/secrets/:alias — drop one, by the key you gave it.

        CHECK ``["warning"]`` ON THE RESULT, exactly as with
        ``client.secrets.unbind()``: the revoke always lands, but a host that
        refuses the re-pushed egress policy leaves this sandbox's requests to
        that hostname failing CLOSED.
        """
        return _to_sandbox_secrets(self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets/{_secret_path(alias)}"))


# ───────────────────────── template builder ─────────────────────────


def _run_code_body(code: str, lang: Optional[str], timeout_ms: int,
                   context: Optional[str], reset: bool) -> Dict[str, Any]:
    body: Dict[str, Any] = {"code": code, "timeout_ms": timeout_ms}
    if lang is not None:
        body["lang"] = lang
    if context is not None:
        body["context"] = context
    if reset:
        body["reset"] = True
    return body


def _run_code_result(r: Dict[str, Any]) -> "ExecResult":
    return ExecResult(stdout=r.get("stdout", ""), stderr=r.get("stderr", ""),
                      exit_code=r.get("exit_code", 0), error=r.get("error"),
                      duration_ms=r.get("duration_ms"), lang=r.get("lang"),
                      timeout_ms=r.get("timeout_ms"),
                      timeout_ms_clamped=r.get("timeout_ms_clamped"),
                      results=r.get("results"), exception=r.get("exception"),
                      context_started=r.get("context_started"), timed_out=r.get("timed_out"))


def _key_body(name: Optional[str], expires_at: Any) -> dict[str, Any]:
    """POST /v1/sandboxes/:id/keys body: an ISO string, or a datetime made into one."""
    if expires_at is not None and hasattr(expires_at, "isoformat"):
        if getattr(expires_at, "tzinfo", None) is None:
            raise ValueError("expires_at: pass a timezone-aware datetime or an ISO 8601 string with an offset")
        expires_at = expires_at.isoformat()
    return _compact({"name": name, "expires_at": expires_at})


def _compact(d: dict[str, Any]) -> dict[str, Any]:
    """Drop None values so unset optionals are ABSENT on the wire — the API
    validates optional fields with schemas that reject explicit null."""
    return {k: v for k, v in d.items() if v is not None}


# ───────────────────────── network policy ─────────────────────────

#: ``0.0.0.0/0`` — every destination. Prefer the selector form
#: (``lambda ctx: [ctx.all_traffic]``), which reads better and cannot be
#: typo'd; this constant stays for callers that want the literal.
ALL_TRAFFIC = "0.0.0.0/0"


@dataclass
class NetworkSelectorCtx:
    """Context handed to the ``allow_out`` / ``deny_out`` callables."""
    all_traffic: str
    rules: dict[str, Any]


def serialize_network(network: dict[str, Any]) -> dict[str, Any]:
    """Resolve the selector callables in a network config into plain JSON.

    The config mirrors the TS SDK:

        {
          "allow_out": ["api.example.com", "8.8.8.8"],   # IPs, CIDRs, hostnames, *.wildcards
          "deny_out":  lambda ctx: [ctx.all_traffic],     # addresses only
          "rules": {"api.example.com": [{"transform": {"headers": {"X-H": "v"}}}]},
          "allow_internet_access": False,
          "residential_proxy": {"country": "us"},       # or True; exit through a residential IP
        }

    **Allow always wins over deny.** Using a hostname requires denying
    everything else, so a domain list cannot read like a restriction while
    leaving egress open. Registering a rule grants no egress by itself —
    reference the host in ``allow_out`` too
    (``lambda ctx: list(ctx.rules.keys())``).

    camelCase keys are accepted as aliases so a config can be shared verbatim
    with the TS SDK.
    """
    rules = network.get("rules") or {}
    ctx = NetworkSelectorCtx(all_traffic=ALL_TRAFFIC, rules=rules)

    def resolve(v: Any) -> Any:
        return v(ctx) if callable(v) else v

    out: dict[str, Any] = {}
    allow_out = resolve(network.get("allow_out", network.get("allowOut")))
    deny_out = resolve(network.get("deny_out", network.get("denyOut")))
    internet = network.get("allow_internet_access", network.get("allowInternetAccess"))
    if allow_out is not None:
        out["allow_out"] = list(allow_out)
    if deny_out is not None:
        out["deny_out"] = list(deny_out)
    if network.get("rules") is not None:
        out["rules"] = rules
    if internet is not None:
        out["allow_internet_access"] = internet
    residential = network.get("residential_proxy", network.get("residentialProxy"))
    if residential is not None:
        out["residential_proxy"] = residential
    return out


@dataclass
class Template:
    """Declarative image builder — parity with the TS ``Template``.

        tpl = (Template.from_python_image("3.12-slim")
                       .pip_install(["fastapi", "uvicorn"])
                       .workdir("/app")
                       .entrypoint("uvicorn app:app --host 0.0.0.0 --port 8000")
                       .ready_cmd("curl -fsS http://127.0.0.1:8000/health"))
        result = tpl.build(dn, name="my-agent")     # POST /v1/templates/from-spec

    Or pass it inline to ``sandboxes.create(image=tpl, ...)`` (no explicit name;
    Platinum derives a deterministic ``inline-<hash>`` template).

    Kept a dataclass (same field layout as 0.1.0) so existing construction,
    equality and ``dataclasses.asdict`` use keeps working — prefer the
    ``entrypoint()``/``ready_cmd()`` chain methods over the underscore fields.
    """

    base: str
    steps: list[dict[str, Any]] = field(default_factory=list)
    _entrypoint: Optional[str] = None
    _ready_cmd: Optional[str] = None
    _capture: Optional[dict[str, Any]] = None

    # ── base image factories ──
    @staticmethod
    def from_image(ref: str) -> "Template":
        return Template(ref)

    @staticmethod
    def from_python_image(version: str) -> "Template":
        return Template(f"python:{version}")

    @staticmethod
    def from_node_image(version: str) -> "Template":
        return Template(f"node:{version}")

    @staticmethod
    def from_bun_image(version: str) -> "Template":
        return Template(f"oven/bun:{version}")

    @staticmethod
    def from_ubuntu_image(version: str) -> "Template":
        return Template(f"ubuntu:{version}")

    @staticmethod
    def from_debian_image(version: str) -> "Template":
        return Template(f"debian:{version}")

    @staticmethod
    def from_alpine_image(version: str) -> "Template":
        return Template(f"alpine:{version}")

    # ── chain ops (return self for fluent chaining) ──
    def env(self, key: str, value: str) -> "Template":
        self.steps.append({"op": "env", "key": key, "value": value})
        return self

    def workdir(self, path: str) -> "Template":
        self.steps.append({"op": "workdir", "path": path})
        return self

    def user(self, user: str) -> "Template":
        self.steps.append({"op": "user", "user": user})
        return self

    def run_cmd(self, cmd: str) -> "Template":
        self.steps.append({"op": "run", "cmd": cmd})
        return self

    def pip_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "pip", "packages": packages})
        return self

    def npm_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "npm", "packages": packages})
        return self

    def apt_install(self, packages: List[str]) -> "Template":
        self.steps.append({"op": "apt", "packages": packages})
        return self

    def container_runtime(self) -> "Template":
        """Include the complete guest kernel module tree for nested containers."""
        self.steps.append({"op": "kernel_modules", "profile": "container"})
        return self

    def copy(self, src: Union[str, bytes], dst: str, mode: Optional[str] = None) -> "Template":
        """Inline copy. Small files only (<256 KiB). ``src`` is a local path
        (read from disk) or raw ``bytes``."""
        if isinstance(src, str):
            with open(src, "rb") as f:
                raw = f.read()
        else:
            raw = bytes(src)
        if len(raw) > 256 * 1024:
            raise ValueError("copy(): file too large for inline (>256 KiB). PUT it after build.")
        step = {"op": "copy", "content_b64": base64.b64encode(raw).decode(), "dst": dst}
        if mode is not None:
            step["mode"] = mode
        self.steps.append(step)
        return self

    def entrypoint(self, cmd: str) -> "Template":
        self._entrypoint = cmd
        return self

    def ready_cmd(self, cmd: str) -> "Template":
        self._ready_cmd = cmd
        return self

    def stateful(self, when: Optional[dict[str, Any]] = None,
                 env: Optional[dict[str, str]] = None) -> "Template":
        """Capture the running builder, memory included, once ``when`` passes.

        ``when`` is the API's capture condition: ``{"cmd": "..."}`` (capture
        once it exits 0), ``{"http": {"port": 8000, "path": "/health"}}``
        (capture once it returns 2xx), and an optional ``"timeoutSec"``
        (default 180, at most 1800). With neither, the capture happens as soon
        as the builder boots. Sandboxes created from the template start from
        the capture with its processes running. ``env`` is set in the builder
        only, and every sandbox inherits it through the capture. Needs
        ``build()``: an inline ``image`` at sandbox create cannot be captured.
        """
        self._capture = {"when": when, "env": env}
        return self

    # ── build ──
    def to_spec(self, name: str, version: str = "1.0.0", *,
                default_cpu: int = 1, default_ram_mb: int = 512,
                default_disk_gb: int = 2, size_mb: int = 1024) -> dict[str, Any]:
        # _compact: unset entrypoint/ready_cmd must be ABSENT, not null — the
        # API's schema rejects explicit null (this 400'd every build that
        # didn't set both).
        return _compact({
            "name": name,
            "version": version,
            "base_image": self.base,
            "steps": self.steps,
            "entrypoint": self._entrypoint,
            "ready_cmd": self._ready_cmd,
            "default_cpu": default_cpu,
            "default_ram_mb": default_ram_mb,
            "default_disk_gb": default_disk_gb,
            "size_mb": size_mb,
            "capture": "stateful" if self._capture is not None else None,
            "capture_condition": (self._capture or {}).get("when"),
            "capture_env": (self._capture or {}).get("env"),
        })

    def to_image_spec(self, *, default_cpu: Optional[int] = None,
                      default_ram_mb: Optional[int] = None,
                      default_disk_gb: Optional[int] = None,
                      size_mb: Optional[int] = None) -> dict[str, Any]:
        """Inline-image shape for ``POST /v1/sandboxes`` (no name/version —
        Platinum derives a deterministic ``inline-<hash>`` template)."""
        if self._capture is not None:
            raise ValueError("stateful(): an inline image cannot be captured. "
                             "Build a named template with build() and create from its name.")
        return _compact({
            "base_image": self.base,
            "steps": self.steps,
            "entrypoint": self._entrypoint,
            "ready_cmd": self._ready_cmd,
            "default_cpu": default_cpu,
            "default_ram_mb": default_ram_mb,
            "default_disk_gb": default_disk_gb,
            "size_mb": size_mb,
        })

    def build(self, dn: "Platinum", name: str, version: str = "1.0.0", *,
              default_cpu: int = 1, default_ram_mb: int = 512,
              default_disk_gb: int = 2, size_mb: int = 1024,
              wait_ms: int = 5 * 60_000) -> dict[str, Any]:
        """POST the spec to /v1/templates/from-spec and poll until the template
        leaves 'building'. Returns ``{id, name, state, build_logs?, content_hash?}``.
        ``wait_ms=0`` fires and returns immediately with state='building'; a
        non-zero wait that expires raises PlatinumTimeoutError (the build keeps
        running server-side — poll ``dn.templates.get(id)``)."""
        spec = self.to_spec(name, version, default_cpu=default_cpu,
                            default_ram_mb=default_ram_mb, default_disk_gb=default_disk_gb,
                            size_mb=size_mb)
        queued = dn.request("POST", "/v1/templates/from-spec", json=spec)
        tid = queued["id"]
        if wait_ms == 0:
            return {"id": tid, "name": name, "state": "building"}
        deadline = time.time() + wait_ms / 1000.0
        while time.time() < deadline:
            for t in dn.request("GET", "/v1/templates"):
                if t.get("id") == tid and t.get("state") in ("ready", "failed"):
                    # The list view strips buildLogs — fetch the detail row for
                    # logs/hash (fall back to whatever the list row carried).
                    detail = t
                    try:
                        got = dn.request("GET", f"/v1/templates/{_resource_id_segment(tid, 'template id')}")
                        if isinstance(got, dict):
                            detail = got
                    except PlatinumError:
                        pass
                    return {"id": tid, "name": name, "state": t["state"],
                            "build_logs": detail.get("buildLogs") or detail.get("build_logs"),
                            "content_hash": detail.get("contentHash") or detail.get("content_hash")}
            time.sleep(3.0)
        # Timing out is an error, not a result — silently returning 'building'
        # was indistinguishable from a real in-progress answer.
        raise PlatinumTimeoutError(
            {"id": tid, "name": name, "state": "building"},
            f"Template.build: template {tid} still building after {wait_ms}ms "
            f"(build continues server-side; poll templates.get('{tid}'))")


# ── volumes ─────────────────────────────────────────────────────────────────
# Imported here, after every name it borrows from this module is defined.
from ._volumes import (  # noqa: E402
    SandboxVolume, Volume, VolumeListing, VolumeMountSpec, VolumeUploader,
    _SandboxVolumes, _Volumes, serialize_volume_mounts,
)

# ── apps ────────────────────────────────────────────────────────────────────
from ._apps import AppConnectionsAPI, AppDomainsAPI, AppsAPI, AppVolumes, AccessMode, EnvMode, MetricsRange  # noqa: E402

__all__ += ["AppsAPI", "AppDomainsAPI", "AppConnectionsAPI", "AppVolumes", "AccessMode", "EnvMode", "MetricsRange"]

from ._agent_runs import AgentRun, AsyncAgentRun, _SandboxAgents  # noqa: E402

# ── async client ──────────────────────────────────────────────────────────
# Imported last so platinum.aio can reference every name defined above (this
# module is already in sys.modules and fully populated at this point).
from .aio import AsyncPlatinum, AsyncProcess, AsyncSandbox  # noqa: E402

__all__ += ["AsyncPlatinum", "AsyncSandbox", "AsyncProcess", "AgentRun", "AsyncAgentRun"]

# ── Workers: deploy a built module to the folder cells boot from ─────────────
def parse_jsonc(text: str) -> Any:
    """wrangler.jsonc is JSON with comments and trailing commas; strip both, outside strings."""
    out: list[str] = []
    i, n, in_str = 0, len(text), False
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_str:
            out.append(ch)
            if ch == "\\":
                out.append(nxt); i += 2; continue
            if ch == '"':
                in_str = False
            i += 1; continue
        if ch == '"':
            in_str = True; out.append(ch); i += 1; continue
        if ch == "/" and nxt == "/":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "/" and nxt == "*":
            i += 2
            while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                i += 1
            i += 2; continue
        out.append(ch); i += 1
    import re as _re
    return _json.loads(_re.sub(r",(\s*[}\]])", r"\1", "".join(out)))


CELLD_ONLY_KEYS = ("kv_namespaces", "r2_buckets", "queues", "workflows", "d1_databases", "assets",
                   "triggers", "worker_loaders", "containers", "define", "rules")


def manifest_from_wrangler(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """The manifest fields for POST /v1/workers/{name}/versions — what celld
    itself writes for this config (pinned against manifests celld 0.6.2 wrote).
    The module is always uploaded as ``index.js``.

    The one-module upload carries Durable Objects, services and string vars.
    Anything else celld deploys (KV, R2, queues, workflows, D1, assets, crons,
    Worker Loaders, containers, define/rules) needs ``celld deploy`` through the
    worker's storage endpoint, and is refused here by name rather than dropped."""
    name = cfg.get("name")
    if not name:
        raise ValueError("wrangler config has no `name`")
    celld_only = [k for k in CELLD_ONLY_KEYS if cfg.get(k) is not None and not (isinstance(cfg.get(k), list) and not cfg.get(k))]
    if celld_only:
        raise ValueError(f"{', '.join(celld_only)}: only `celld deploy` can deploy {'this' if len(celld_only) == 1 else 'these'} "
                         "— use `pt worker deploy` with celld, or workers.storage_credentials()")
    for k, v in (cfg.get("vars") or {}).items():
        if not isinstance(v, str):
            raise ValueError(f"var {k} must be a string, as celld requires")
    do_bindings = list((cfg.get("durable_objects") or {}).get("bindings") or [])
    sqlite: list[str] = []
    new_classes: list[str] = []
    for m in cfg.get("migrations") or []:
        for c in m.get("new_sqlite_classes") or []:
            if c not in sqlite:
                sqlite.append(c)
        for c in m.get("new_classes") or []:
            if c not in new_classes:
                new_classes.append(c)
    bindings: list[Dict[str, Any]] = []
    for b in do_bindings:
        entry: Dict[str, Any] = {"class_name": b["class_name"], "name": b["name"], "type": "durable_object_namespace"}
        if b.get("script_name"):
            entry["script_name"] = b["script_name"]
        bindings.append(entry)
    # celld's order: Durable Objects, then services, then vars sorted by name.
    for sv in cfg.get("services") or []:
        s_entry: Dict[str, Any] = {"name": sv["binding"], "service": sv["service"], "type": "service"}
        if sv.get("environment"):
            s_entry["environment"] = sv["environment"]
        bindings.append(s_entry)
    for k in sorted((cfg.get("vars") or {}).keys()):
        v = cfg["vars"][k]
        bindings.append({"name": k, "text": v, "type": "plain_text"})
    migrations: Dict[str, list[str]] = {}
    if sqlite:
        migrations["new_sqlite_classes"] = sqlite
    if new_classes:
        migrations["new_classes"] = new_classes
    raw: Dict[str, Any] = {"bindings": bindings}
    if cfg.get("compatibility_date"):
        raw["compatibility_date"] = cfg["compatibility_date"]
    raw["main_module"] = "index.js"
    raw["migrations"] = migrations
    return {"script_name": name, "main_module": "index.js", "do_classes": [b["class_name"] for b in do_bindings],
            "sqlite_classes": sqlite, "raw_metadata": raw}


class _Workers:
    """``client.workers`` — deploy without storage credentials."""
    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", "/v1/workers"))

    def get(self, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/workers/{_resource_id_segment(name, 'worker name')}"))

    def deploy_version(self, name: str, *, bundle: bytes, manifest: Dict[str, Any]) -> dict[str, Any]:
        """Upload a built module + manifest; the version is content-addressed."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/versions",
            files={"bundle": ("index.js", bundle, "application/javascript")}, data={"manifest": _json.dumps(manifest)}))

    def activate(self, name: str, version: str) -> dict[str, Any]:
        """Point the worker at a version; running cells adopt it in place within 30 s."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/activate", json={"version": version}))

    def storage_credentials(self, name: str, *, ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """A short-lived S3 credential for this worker's folder, for stock celld tooling
        (``celld deploy . --bucket <bucket> --endpoint <endpoint> --region <region>``
        with AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/storage-credentials",
            json={"ttl_seconds": ttl_seconds} if ttl_seconds else {}))

    def deploy(self, name: str, *, wrangler: Dict[str, Any], bundle: bytes) -> dict[str, Any]:
        """Build the manifest from wrangler config, upload, activate."""
        v = self.deploy_version(name, bundle=bundle, manifest=manifest_from_wrangler(wrangler))
        return self.activate(name, str(v["version"]))
