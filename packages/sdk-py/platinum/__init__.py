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

The client is synchronous (httpx.Client). It performs no automatic retries —
a 429 or a failed create is surfaced to the caller, never silently retried.
"""

from __future__ import annotations

import base64
import json as _json
import os
import time
from dataclasses import dataclass, field
from typing import Any, Dict, Iterator, List, Optional, Union, cast

import httpx

__all__ = [
    "Platinum", "Sandbox", "Template", "ExecResult",
    # errors
    "PlatinumError", "ValidationError", "AuthenticationError", "ForbiddenError",
    "NotFoundError", "ConflictError", "RateLimitError", "ServerError",
    "PlatinumTimeoutError", "PlatinumConnectionError",
    "ALL_TRAFFIC",
    "serialize_network",
]

# Default per-request timeout (seconds). Share/file bulk I/O overrides per call.
_DEFAULT_TIMEOUT = 60.0
_SHARE_TIMEOUT = 5 * 60.0

_Bytes = Union[bytes, bytearray, str]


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
    """429 — rate limited. The SDK never auto-retries (by contract); back off
    using ``retry_after_seconds`` when the server provided it."""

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


class PlatinumConnectionError(PlatinumError):
    """Transport failure — DNS, refused connection, TLS, socket reset.
    status == 0; ``__cause__`` carries the underlying httpx error."""

    def __init__(self, body: Any, message: str):
        super().__init__(0, body, message, "connection_error")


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

    def check(self) -> "ExecResult":
        """Raise if exit_code != 0 (analogous to subprocess.check_output)."""
        if self.exit_code != 0:
            raise PlatinumError(0, self, f"exec exit_code={self.exit_code}: {self.stderr or self.error}",
                                "exec_nonzero_exit")
        return self


# ───────────────────────── client ─────────────────────────


class Platinum:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = _DEFAULT_TIMEOUT,
                 transport: Optional[httpx.BaseTransport] = None):
        """``transport`` injects an httpx transport (e.g. ``httpx.MockTransport``
        in tests) — the counterpart of the TS SDK's ``fetch`` option."""
        self.token = token or os.environ.get("PT_TOKEN")
        if not self.token:
            raise ValueError("Platinum(token=...) or PT_TOKEN env required")
        self.api_url = (api_url or os.environ.get("PT_API_URL") or "http://127.0.0.1:3000").rstrip("/")
        # No retries: httpx.Client does not retry by default, and we never wrap
        # it in a retrying transport — the no-auto-retry / no-429-retry contract.
        # follow_redirects matches fetch() in the TS SDK, so a 307/308 from the
        # API is transparent instead of surfacing as an exception.
        self._http = httpx.Client(timeout=timeout, follow_redirects=True,
                                  headers={"authorization": f"Bearer {self.token}"},
                                  transport=transport)
        self.sandboxes = _Sandboxes(self)
        self.templates = _Templates(self)
        self.regions = _Regions(self)
        self.health = _Health(self)
        self.webhooks = _Webhooks(self)
        self.volumes = _Volumes(self)
        self.secrets = _Secrets(self)

    def __enter__(self) -> "Platinum":
        return self

    def __exit__(self, *a: object) -> None:
        self._http.close()

    def close(self) -> None:
        self._http.close()

    # ──────────── low-level request (escape hatch) ────────────
    def request(self, method: str, path: str, *,
                json: Optional[dict[str, Any]] = None,
                query: Optional[Dict[str, Any]] = None,
                content: Optional[_Bytes] = None,
                raw: bool = False,
                timeout: Optional[float] = None) -> Any:
        """Issue a raw request. Returns parsed JSON, or raw ``bytes`` when
        ``raw=True``. Drops ``None``/empty query values. Redirects are followed
        (like fetch in the TS SDK); any status >= 400 raises the matching
        PlatinumError subclass, and transport failures raise
        PlatinumTimeoutError / PlatinumConnectionError."""
        kwargs: dict[str, Any] = {}
        if json is not None:
            kwargs["json"] = json
        if content is not None:
            kwargs["content"] = content
        if query:
            params = {k: v for k, v in query.items() if v is not None and v != ""}
            if params:
                kwargs["params"] = params
        if timeout is not None:
            kwargs["timeout"] = timeout
        try:
            r = self._http.request(method, self.api_url + path, **kwargs)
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
            raise _error_from_response(method, path, r.status_code, body, retry_after)
        if raw:
            return r.content
        try:
            return r.json()
        except Exception:
            return r.text

    # Backward-compatible internal alias.
    def _req(self, method: str, path: str, json: Optional[dict[str, Any]] = None) -> Any:
        return self.request(method, path, json=json)

    def me(self) -> dict[str, Any]:
        """Identity + role of the current bearer token."""
        return cast("dict[str, Any]", self.request("GET", "/v1/me"))


class _Sandboxes:
    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, *,
               template: Optional[str] = None,
               image: Optional[Union["Template", dict[str, Any]]] = None,
               type: Optional[str] = None,
               region: Optional[str] = None,
               name: Optional[str] = None,
               cpu: Optional[int] = None,
               ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None,
               gpus: Optional[int] = None,
               env: Optional[dict[str, Any]] = None,
               env_vars: Optional[dict[str, Any]] = None,
               volume_ids: Optional[List[str]] = None,
               ssh_keys: Optional[List[str]] = None,
               language: Optional[str] = None,
               parent_id: Optional[str] = None,
               auto_stop_minutes: Optional[int] = None,
               auto_archive_days: Optional[int] = None,
               auto_delete_days: Optional[int] = None,
               metadata: Optional[dict[str, Any]] = None,
               expose: Optional[list[dict[str, Any]]] = None,
               allow_internet_access: Optional[bool] = None,
               network: Optional[dict[str, Any]] = None,
               secrets: Optional[List[Any]] = None,
               wait_for_running: bool = False,
               wait_timeout_ms: Optional[int] = None) -> "Sandbox":
        """Create a sandbox. Pass ``template`` (pre-built name/id) or ``image``
        (a ``Template`` builder or a raw image-spec dict) — mutually exclusive.

        With ``wait_for_running=True`` the server holds the POST open until the
        sandbox is ``running`` (no client-side polling). Inline-image builds can
        run minutes — raise ``wait_timeout_ms`` accordingly (e.g. 600_000).

        Each ``expose`` entry: ``{"port": int, "public": bool=False,
        "ttl_seconds": int?}``. Max 8; the URL(s) fold into the create response.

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
        """
        body: Dict[str, Any] = {}
        if template is not None:
            body["template"] = template
        if image is not None:
            body["image"] = image.to_image_spec() if isinstance(image, Template) else image
        for k, v in (
            ("type", type), ("region", region), ("name", name), ("cpu", cpu),
            ("ram_mb", ram_mb), ("disk_gb", disk_gb), ("gpus", gpus),
            ("env", env), ("envVars", env_vars), ("volume_ids", volume_ids),
            ("ssh_keys", ssh_keys), ("language", language),
            ("parent_id", parent_id),
            ("auto_stop_minutes", auto_stop_minutes),
            ("auto_archive_days", auto_archive_days),
            ("auto_delete_days", auto_delete_days),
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

        query = None
        rpc_timeout = None
        # Passing wait_timeout_ms alone implies waiting (same rule as the TS
        # SDK, where waitTimeoutMs without waitForRunning already waited).
        if wait_for_running or wait_timeout_ms is not None:
            effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            # Keep the connection open slightly beyond the server-side hold.
            rpc_timeout = effective_wait / 1000.0 + 30.0

        r = self._c.request("POST", "/v1/sandboxes", json=body, query=query, timeout=rpc_timeout)
        return Sandbox(self._c, r["id"], state=r.get("state"), name=r.get("name"),
                       host_id=r.get("host_id"), warm=r.get("warm"), exposed=r.get("exposed") or [])

    def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{sandbox_id}"))

    def connect(self, sandbox_id: str) -> "Sandbox":
        """Fetch an existing sandbox by id and return a hydrated handle
        (name/host_id populated; verifies existence — 404 → NotFoundError)."""
        s = self.get(sandbox_id)
        return Sandbox(self._c, s["id"], state=s.get("state"), name=s.get("name"),
                       host_id=s.get("hostId"))

    def list(self, *, limit: int = 50, offset: int = 0,
             state: Optional[str] = None, parent_id: Optional[str] = None,
             roots_only: bool = False) -> dict[str, Any]:
        """List sandboxes (paginated). Returns ``{rows, total, has_more}``.

        ``parent_id`` narrows to that sandbox's direct children;
        ``roots_only=True`` narrows to top-level sandboxes. ``roots_only``
        wins, so passing both cannot produce a contradictory filter.
        """
        return cast("dict[str, Any]", self._c.request("GET", "/v1/sandboxes",
                               query={"paginated": "true", "limit": limit,
                                      "offset": offset, "state": state,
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
                    self._c.request("GET", f"/v1/sandboxes/{sandbox_id}/children"))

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
        self._c.request("DELETE", f"/v1/sandboxes/{sandbox_id}")

    def rename(self, sandbox_id: str, name: Optional[str]) -> dict[str, Any]:
        """Set or clear a sandbox's display label. Pass ``None``/``""`` to clear.
        Raises PlatinumError(409) if another active sandbox uses the name."""
        return cast("dict[str, Any]", self._c.request(
            "PATCH", f"/v1/sandboxes/{sandbox_id}", json={"name": name}))


class _Templates:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/templates"))

    def get(self, template_id: str) -> dict[str, Any]:
        """GET /v1/templates/:id — one template incl. state/build fields
        (build internals are stripped unless you own it)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/templates/{template_id}"))

    def delete(self, template_id: str) -> None:
        """DELETE /v1/templates/:id — refuses while a build is in flight or a
        live sandbox still uses the template (409)."""
        self._c.request("DELETE", f"/v1/templates/{template_id}")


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
        return cast("dict[str, Any]", self._c.request("PATCH", f"/v1/webhooks/{webhook_id}",
                               json=_compact({"enabled": enabled, "url": url, "events": events})))

    def delete(self, webhook_id: str) -> None:
        self._c.request("DELETE", f"/v1/webhooks/{webhook_id}")

    def test(self, webhook_id: str) -> dict[str, Any]:
        """POST /v1/webhooks/:id/test — synthetic ping through the real
        delivery path. Poll deliveries() for the result."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/webhooks/{webhook_id}/test", json={}))

    def deliveries(self, webhook_id: str, status: Optional[str] = None,
                   limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/webhooks/{webhook_id}/deliveries",
                               query={"status": status, "limit": limit, "offset": offset}))

    def retry_delivery(self, webhook_id: str, delivery_id: str) -> dict[str, Any]:
        """POST — retry a failed/dead-lettered delivery now, fresh attempt budget."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/retry", json={}))


class _Volumes:
    """Persistent volumes (feature-gated server-side — routes 404 when the
    deployment has volumes disabled). Host-local, single-attach."""

    def __init__(self, client: "Platinum"):
        self._c = client

    def create(self, size_gb: Optional[int] = None, mount_path: Optional[str] = None,
               sandbox_id: Optional[str] = None, host_id: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/volumes — allocate. Pass ``sandbox_id`` to pin to that
        sandbox's host AND auto-attach when it's running."""
        return cast("dict[str, Any]", self._c.request("POST", "/v1/volumes",
                               json=_compact({"size_gb": size_gb, "mount_path": mount_path,
                                              "sandbox_id": sandbox_id, "host_id": host_id})))

    def list(self, include_deleted: bool = False) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/volumes",
                               query={"include_deleted": "true" if include_deleted else None}))

    def get(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/volumes/{volume_id}"))

    def delete(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("DELETE", f"/v1/volumes/{volume_id}"))

    def attach(self, volume_id: str, sandbox_id: str, mount_path: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/volumes/:id/attach — hot-attach to a RUNNING sandbox on
        the same host (virtio-blk + guest mount, ~1s)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{volume_id}/attach",
                               json=_compact({"sandbox_id": sandbox_id, "mount_path": mount_path})))

    def detach(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/volumes/{volume_id}/detach", json={}))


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


def _secret_path(secret_id: str) -> str:
    """Encode an id into one path segment. A malformed id then 404s instead of
    reaching a different route — and the scope gate refuses ``%`` outright, so
    a smuggled path can never be graded as a weaker scope than it deserves."""
    from urllib.parse import quote
    return quote(str(secret_id or ""), safe="")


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
    return {
        "binding_id": _str(r.get("binding_id")),
        "secret_id": _str(r.get("secret_id")),
        "secret_name": _str_or_none(r.get("secret_name")),
        "alias": alias,
        "env_name": alias,
        "hosts": _str_list(r.get("hosts")),
        "header": _str_or_none(r.get("header")),
        "on_echo": on_echo if on_echo in ("redact", "block") else None,
        "gen": r.get("gen") if isinstance(r.get("gen"), int) else None,
        "state": state,
    }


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

    def create(self, name: str, value: str, *, allow: List[str], headers: List[str],
               description: Optional[str] = None,
               on_echo: Optional[str] = None) -> dict[str, Any]:
        """POST /v1/secrets — store a credential. Returns metadata, never the value.

        ``allow`` is EXACT hostnames (no wildcards) and ``headers`` is the
        request headers the proxy may write the value into. Both are required
        and non-empty: a secret with no destination, or nowhere to land, can
        never be spent.
        """
        body: Dict[str, Any] = {"name": name, "value": value,
                                "allow": _check_allow(allow), "headers": headers}
        if description is not None:
            body["description"] = description
        if on_echo is not None:
            body["on_echo"] = on_echo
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


class _Regions:
    def __init__(self, client: "Platinum"):
        self._c = client

    def list(self) -> list[dict[str, Any]]:
        """Regions with at least one ready host."""
        return cast("list[dict[str, Any]]", self._c.request("GET", "/v1/regions"))


class _Health:
    def __init__(self, client: "Platinum"):
        self._c = client

    def check(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", "/health"))


# ───────────────────────── sandbox handle ─────────────────────────


class Sandbox:
    def __init__(self, client: Platinum, sandbox_id: str, *,
                 state: Optional[str] = None, name: Optional[str] = None,
                 host_id: Optional[str] = None, warm: Optional[bool] = None,
                 exposed: Optional[list[dict[str, Any]]] = None):
        self._c = client
        self.id = sandbox_id
        # True if create() returned a warm-pool VM (claim, not fresh spawn).
        self.warm = bool(warm)
        self.name = name
        self.host_id = host_id
        # Ports pre-exposed via the inline `expose:` field on create — list of
        # {port, url, token?, public}. Empty when the spawn wasn't expose-on-create.
        self.exposed: list[dict[str, Any]] = exposed or []
        self.files = _SandboxFiles(self)
        self.secrets = _SandboxSecrets(self)
        # virtio-fs share DISABLED 2026-07-15 — `sbx.share` removed from the SDK
        # surface: nothing uses /mnt/pt-share (clients use exec + the files API),
        # it caused repeated boot/resume incidents, so the platform no longer
        # attaches it and the API doesn't register the /share/* routes. The
        # _SandboxShare class is kept below; restore this line to re-enable.
        # self.share = _SandboxShare(self)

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
        .stop()/.pause()). Raises PlatinumError on a terminal failure state and
        PlatinumTimeoutError on deadline. Always polls at least once."""
        deadline = time.time() + timeout
        while True:
            last = self.refresh()
            st = last.get("state")
            if st == target:
                return last
            if (st or "").startswith("failed") or st in ("lost", "deleted"):
                raise PlatinumError(0, last, f"sandbox {self.id} terminal: {st}", "terminal_state")
            if time.time() + interval >= deadline:
                break
            time.sleep(interval)
        raise PlatinumTimeoutError(last, f"timeout waiting for {target} ({last.get('state')})")

    def delete(self) -> None:
        self._c.sandboxes.delete(self.id)

    def pause(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{self.id}/pause", json={})

    def resume(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{self.id}/resume", json={})

    def fork(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/fork", json={}))

    def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                 clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Take a DISK snapshot. ``name`` is accepted for compatibility but
        currently ignored by the API. The scrub flags wipe secrets before the
        disk image is taken (useful for snapshots that will be shared).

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
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/snapshot",
                               json=_compact({"name": name, "scrub_env": scrub_env,
                                              "clear_tmp": clear_tmp,
                                              "clear_ssh_keys": clear_ssh_keys})))

    def archive(self) -> None:
        self._c.request("POST", f"/v1/sandboxes/{self.id}/archive", json={})

    def rename(self, name: Optional[str]) -> dict[str, Any]:
        """Set or clear this sandbox's display label. Raises PlatinumError(409)
        if another active sandbox already uses the name."""
        s = self._c.sandboxes.rename(self.id, name)
        self.name = s.get("name")
        return s

    def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/backup", json={}))

    def kill(self) -> None:
        """Alias of delete() — the name most sandbox users reach for first."""
        self.delete()

    def stop(self, wait_for_stopped: bool = False,
             wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/stop — stop the VM, keep identity + disk (restart later
        with .start()). ``wait_for_stopped`` holds the response server-side
        until the host confirms (no client polling; server caps at 60s)."""
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/stop", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    def start(self, wait_for_running: bool = False,
              wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/start — start a stopped/archived sandbox (also retries a
        transiently failed resume). Same wait semantics as .stop()."""
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
               disk_gb: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/resize — change cpu/ram_mb/disk_gb of a STOPPED sandbox
        and cold-boot it at the new size. Disk survives; in-memory state does
        not. disk_gb can only grow."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/resize",
                               json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    def clone(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/clone — boot a NEW sandbox from one of this sandbox's
        snapshots (latest when omitted). The source keeps running."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/clone",
                               json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    def list_snapshots(self) -> list[dict[str, Any]]:
        """GET /:id/snapshots — snapshots taken of this sandbox (newest first)."""
        return cast("list[dict[str, Any]]", self._c.request("GET", f"/v1/sandboxes/{self.id}/snapshots"))

    def delete_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        """DELETE /:id/snapshots/:snapId — free the snapshot row + on-host blob."""
        return cast("dict[str, Any]", self._c.request(
            "DELETE", f"/v1/sandboxes/{self.id}/snapshots/{snapshot_id}"))

    def restore(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/restore — roll THIS sandbox back to a snapshot (latest
        when omitted). Returns state='resuming'; wait_running() to block."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/restore",
                               json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    def restore_from_backup(self) -> dict[str, Any]:
        """POST /:id/restore-from-backup — rebuild this sandbox from its
        off-host backup (409 when no backup exists)."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/restore-from-backup", json={}))

    # ── exec / run-code ──
    def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000) -> ExecResult:
        """Run a command. Pass argv (``["ls","-la"]``, direct execve) or a
        plain string (``"echo hi && ls"``, wrapped in sh -c by the API)."""
        # Client deadline sits comfortably above the server's own guest timeout
        # + queued-path hold so the server always answers first.
        r = self._c.request("POST", f"/v1/sandboxes/{self.id}/exec",
                            json={"cmd": cmd, "timeout_ms": timeout_ms},
                            timeout=timeout_ms / 1000.0 + 10.0)
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"))

    def sh(self, script: str, timeout_ms: int = 30_000) -> ExecResult:
        return self.exec(["sh", "-c", script], timeout_ms=timeout_ms)

    def run_code(self, code: str, lang: Optional[str] = None, timeout_ms: int = 30_000) -> ExecResult:
        """Run a snippet. When ``lang`` is omitted the sandbox's create-time
        ``language`` applies (server default: python)."""
        body: Dict[str, Any] = {"code": code, "timeout_ms": timeout_ms}
        if lang is not None:
            body["lang"] = lang
        r = self._c.request("POST", f"/v1/sandboxes/{self.id}/run-code",
                            json=body, timeout=timeout_ms / 1000.0 + 10.0)
        return ExecResult(stdout=r.get("stdout", ""), stderr=r.get("stderr", ""),
                          exit_code=r.get("exit_code", 0), error=r.get("error"),
                          duration_ms=r.get("duration_ms"), lang=r.get("lang"))

    # ── networking ──
    def expose(self, port: int, public: Optional[bool] = None,
               ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """POST /:id/expose — publish a port through the edge proxy. Default is
        a private HMAC-token URL; ``public=True`` skips the token.
        ``ttl_seconds`` bounds how long the signed URL stays valid."""
        res = cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/expose",
                               json=_compact({"port": port, "public": public,
                                              "ttl_seconds": ttl_seconds})))
        # keep the local cache (and exposed_url()) in sync with this post-create expose
        entry: dict[str, Any] = {"port": port, "url": res.get("url"),
                                 "token": res.get("token"), "public": res.get("token") is None}
        self.exposed = [e for e in self.exposed if e.get("port") != port] + [entry]
        return res

    def unexpose(self, port: int) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{self.id}/expose/{port}")
        self.exposed = [e for e in self.exposed if e.get("port") != port]

    def revoke_expose_token(self, token: str, reason: Optional[str] = None) -> dict[str, Any]:
        """POST /:id/expose/revoke — kill ONE leaked preview token without
        tearing down the port (other clients' tokens keep working)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/expose/revoke",
                               json=_compact({"token": token, "reason": reason})))

    def set_egress_policy(self, mode: str, cidrs: List[str]) -> dict[str, Any]:
        """POST /:id/egress-policy — outbound network policy (nftables on the
        host). ``mode`` names the LIST's role, not the default verdict:
        'allow' → listed CIDRs are BLOCKED, everything else allowed (deny-list);
        'deny'  → listed CIDRs are ALLOWED, everything else blocked (allow-list).
        Kill all egress: mode='deny', cidrs=[] (or mode='allow', ['0.0.0.0/0'])."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self.id}/egress-policy",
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
            "POST", f"/v1/sandboxes/{self.id}/network", json=serialize_network(network or {})))

    def get_network(self) -> dict[str, Any]:
        """GET /:id/network — the policy currently in force."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{self.id}/network"))

    def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        """POST /:id/ssh-keys — replace /root/.ssh/authorized_keys with these keys."""
        return cast("dict[str, Any]", self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    def metrics(self) -> dict[str, Any]:
        """GET /:id/metrics — allocated resources + live cpu/mem/disk
        utilisation (live values are None until the first heartbeat sample,
        ~30s after start)."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{self.id}/metrics"))

    def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        """GET /:id/usage — cumulative billed usage (cpu-hours, ram-gb-hours,
        cost) plus live utilisation; ``since_ms`` bounds the window."""
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{self.id}/usage",
                               query={"since_ms": since_ms}))

    def __repr__(self) -> str:
        return f"<Sandbox id={self.id}>"


class _SandboxFiles:
    """vsock file ops — small reads/writes anywhere in the guest FS."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", self._c.request("GET", f"/v1/sandboxes/{self._id}/files",
                               query={"path": path}, raw=True, timeout=timeout))

    def write(self, path: str, body: _Bytes, timeout: Optional[float] = None) -> None:
        self._c.request("PUT", f"/v1/sandboxes/{self._id}/files",
                        query={"path": path}, content=body, timeout=timeout)

    def delete(self, path: str, recurse: bool = False) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{self._id}/files",
                        query={"path": path, "recurse": "true" if recurse else None})

    def exists(self, path: str) -> bool:
        """stat() that answers False instead of raising NotFoundError."""
        try:
            self._c.request("GET", f"/v1/sandboxes/{self._id}/files/stat", query={"path": path})
            return True
        except PlatinumError as e:
            if e.status == 404:
                return False
            raise

    def find(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/find — filenames under ``path`` matching a glob
        (whatever ``find -name`` accepts). Returns matched paths."""
        r = self._c.request("GET", f"/v1/sandboxes/{self._id}/files/find",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("matches") or [])

    def grep(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        """GET /:id/files/grep — recursive content search. Returns one
        ``file:line:content`` string per match."""
        r = self._c.request("GET", f"/v1/sandboxes/{self._id}/files/grep",
                            query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("lines") or [])

    def replace(self, path: str, find: str, replace: str, glob: str = "*") -> dict[str, Any]:
        """POST /:id/files/replace — in-place ``sed -E`` find/replace across
        files under ``path`` (``glob`` restricts which files)."""
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self._id}/files/replace",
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
        route = f"/v1/sandboxes/{self._id}/files/watch"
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
        r = self._c.request("GET", f"/v1/sandboxes/{self._id}/files/list", query={"path": path})
        if isinstance(r, dict) and r.get("ok") is False:
            raise PlatinumError(0, r, r.get("error") or f"files.list {path} failed")
        return cast("list[dict[str, Any]]", (r or {}).get("entries") or [])

    def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{self._id}/files/stat", query={"path": path}))

    def mkdir(self, path: str) -> None:
        self._c.request("POST", f"/v1/sandboxes/{self._id}/files/mkdir", query={"path": path})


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
        return _to_sandbox_secrets(self._c.request("GET", f"/v1/sandboxes/{self._id}/secrets"))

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
            "PUT", f"/v1/sandboxes/{self._id}/secrets", json=body))

    def detach(self, alias: str) -> dict[str, Any]:
        """DELETE /:id/secrets/:alias — drop one, by the key you gave it.

        CHECK ``["warning"]`` ON THE RESULT, exactly as with
        ``client.secrets.unbind()``: the revoke always lands, but a host that
        refuses the re-pushed egress policy leaves this sandbox's requests to
        that hostname failing CLOSED.
        """
        return _to_sandbox_secrets(self._c.request(
            "DELETE", f"/v1/sandboxes/{self._id}/secrets/{_secret_path(alias)}"))


class _SandboxShare:
    """virtio-fs bulk transfer — works while the sandbox is paused."""

    def __init__(self, sbx: "Sandbox"):
        self._c = sbx._c
        self._id = sbx.id

    def info(self) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("GET", f"/v1/sandboxes/{self._id}/share/info"))

    def list(self, path: str = "") -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{self._id}/share/list", query={"path": path}))

    def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request(
            "GET", f"/v1/sandboxes/{self._id}/share/stat", query={"path": path}))

    def get(self, path: str, timeout: float = _SHARE_TIMEOUT) -> bytes:
        return cast("bytes", self._c.request("GET", f"/v1/sandboxes/{self._id}/share/get",
                               query={"path": path}, raw=True, timeout=timeout))

    def put(self, path: str, body: _Bytes, timeout: float = _SHARE_TIMEOUT) -> dict[str, Any]:
        return cast("dict[str, Any]", self._c.request("POST", f"/v1/sandboxes/{self._id}/share/put",
                               query={"path": path}, content=body, timeout=timeout))

    def mkdir(self, path: str) -> None:
        self._c.request("POST", f"/v1/sandboxes/{self._id}/share/mkdir", query={"path": path})

    def delete(self, path: str, recursive: bool = False) -> None:
        self._c.request("DELETE", f"/v1/sandboxes/{self._id}/share/delete",
                        query={"path": path, "recursive": "1" if recursive else None})


# ───────────────────────── template builder ─────────────────────────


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
        })

    def to_image_spec(self, *, default_cpu: Optional[int] = None,
                      default_ram_mb: Optional[int] = None,
                      default_disk_gb: Optional[int] = None,
                      size_mb: Optional[int] = None) -> dict[str, Any]:
        """Inline-image shape for ``POST /v1/sandboxes`` (no name/version —
        Platinum derives a deterministic ``inline-<hash>`` template)."""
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
                        got = dn.request("GET", f"/v1/templates/{tid}")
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


# ── async client ──────────────────────────────────────────────────────────
# Imported last so platinum.aio can reference every name defined above (this
# module is already in sys.modules and fully populated at this point).
from .aio import AsyncPlatinum, AsyncSandbox  # noqa: E402

__all__ += ["AsyncPlatinum", "AsyncSandbox"]
