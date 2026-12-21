"""Async Platinum client — a full mirror of the sync surface over
``httpx.AsyncClient``. Every method matches the sync client 1:1, just awaited:

    from platinum import AsyncPlatinum          # or: from platinum.aio import AsyncPlatinum

    async with AsyncPlatinum(token="pt_live_...", api_url="https://api.platinum.dev") as dn:
        sbx = await dn.sandboxes.create(template="pt-base", wait_for_running=True)
        r = await sbx.exec(["uname", "-a"])
        print(r.stdout)
        await sbx.delete()

Same contracts as the sync client: the same retries, redirects followed,
typed PlatinumError subclasses, PT_TOKEN/PT_API_URL env fallbacks.
"""

from __future__ import annotations

import copy
import asyncio
import json as _json
import os
import time
from typing import Any, AsyncIterator, Dict, List, Optional, Union, cast

import httpx

from ._retry import budget as retry_budget, delay as retry_delay, note_response, resendable, retries_option, runtime, should_retry
from ._regional import RegionalRoutes, create_region, is_bare_resource, regional_fallback, routed_id, routes_for as _routes_for

from . import (
    _pinnable_origin,
    AtomicReplaceUnsupportedError,
    ConflictError,
    ExecResult,
    NotFoundError,
    PlatinumConnectionError,
    FILE_WRITE_PART_BYTES,
    MAX_EXEC_TIMEOUT_MS,
    PlatinumError,
    _FILE_WRITE_PARTS_IN_FLIGHT,
    _file_parts,
    _join_argv,
    _join_failed,
    _sized_file_body,
    _write_limit_from,
    PlatinumTimeoutError,
    ProcessEvent,
    ProcessLogs,
    Template,
    _atomic_route_missing,
    _attach_idempotency_key,
    _REDIRECT_STATUSES,
    _answer,
    _maybe_made,
    _next_hop,
    _origin_of,
    _request_key,
    _compact,
    _run_code_body,
    _run_code_result,
    _key_body,
    _browser_wait,
    _metadata_query,
    serialize_network,
    # runners — one definition of the wire shapes, shared with the sync client.
    Runner,
    _RUNNER_FINISH_TIMEOUT,
    _cache_tag_segment,
    _check_ttl,
    _finish_body,
    _finish_verdict,
    _idempotency_headers,
    _oidc_body,
    _runner_create_body,
    _runner_info,
    _to_runner_caches,
    _update_body,
    _error_from_response,
    _DEFAULT_TIMEOUT,
    DEFAULT_API_URL,
    # managed processes — one definition of the wire shapes (body builders, the
    # SSE reassembler, the record projection) AND of the stream loop's decision
    # table (_ProcStreamer), shared with the sync client so the two halves
    # cannot drift on what an offset, an exit code, or the server's duration cap
    # means.
    _PROC_STREAM_RECONNECTS,
    _PROC_WIRE_ENCODING,
    _ProcStreamer,
    _SSEFrames,
    _apply_proc_record,
    _normalize_proc_cmd,
    _proc_start_body,
    _proc_stdin_body,
    _to_process_logs,
    # org secrets — one definition of the projections, shared with the sync
    # client, so the two can never disagree about what is (never) returned.
    _check_allow,
    _file_name_segment,
    _port_segment,
    _resource_id_segment,
    _resume_query,
    _resume_slack_s,
    _SNAPSHOT_NAME_DEPRECATED,
    _TYPE_DEPRECATED,
    _warn_deprecated,
    _secret_path,
    _serialize_secret_attach,
    _str,
    _to_binding,
    _to_sandbox_secrets,
    _to_secret,
    _to_secret_page,
    # waited lifecycle calls — one definition of the continuation past the
    # server's 60s hold, shared with the sync client.
    _WAIT_CONTINUE_INTERVAL,
    _poll_timeout,
    _settled,
    _terminal_message,
    _wait_timeout_message,
)

from ._agent_runs import _AsyncSandboxAgents
from ._volumes import (
    AsyncSandboxVolume,
    AsyncVolume,
    _AsyncSandboxVolumes,
    _AsyncVolumes,
    serialize_volume_mounts,
)
from ._apps import AsyncAppConnectionsAPI, AsyncAppDomainsAPI, AsyncAppsAPI

__all__ = ["AsyncPlatinum", "AsyncSandbox", "AsyncProcess", "AsyncVolume", "AsyncSandboxVolume",
           "AsyncAppsAPI", "AsyncAppDomainsAPI", "AsyncAppConnectionsAPI"]

_Bytes = Union[bytes, bytearray, str]


class AsyncPlatinum:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = _DEFAULT_TIMEOUT,
                 transport: Optional[httpx.AsyncBaseTransport] = None,
                 retries: int = 3,
                 regional_routing: Optional[bool] = None):
        """``retries`` and ``regional_routing``: as for :class:`Platinum`."""
        self._retries = retries_option(retries)
        self._timeout = timeout
        self.token = token or os.environ.get("PT_TOKEN")
        if not self.token:
            raise ValueError("AsyncPlatinum(token=...) or PT_TOKEN env required")
        self.api_url = (api_url or os.environ.get("PLATINUM_API_URL") or os.environ.get("PT_API_URL")
                        or DEFAULT_API_URL).rstrip("/")
        # Regional routing: the same routes as the sync client (shared per
        # default host in this process, and by every pinned copy).
        self._routes: Optional[RegionalRoutes] = _routes_for(
            self.api_url, DEFAULT_API_URL, regional_routing, os.environ.get("PLATINUM_REGIONAL_ROUTING"))
        # Same retry / follow-redirects contract as the sync client.
        self._http = httpx.AsyncClient(timeout=timeout, follow_redirects=True,
                                       headers={"authorization": f"Bearer {self.token}"},
                                       transport=transport)
        self._origins: dict[str, "AsyncPlatinum"] = {}
        self._bind_namespaces()

    def _for_origin(self, origin: Optional[str]) -> "AsyncPlatinum":
        """This client, addressed at another API origin (see ``Platinum._for_origin``).
        Sandbox handles pin themselves to the control plane that owns the sandbox,
        but only when ``_pinnable_origin`` accepts it (it gets the token)."""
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
            # still went to the global endpoint.
            pinned = copy.copy(self)
            pinned.api_url = o
            pinned._bind_namespaces()
            self._origins[o] = pinned
        return pinned

    async def _origin_for(self, routes: RegionalRoutes, method: str, path: str, body: Any) -> str:
        """The origin a call starts on (see ``Platinum._origin_for``)."""
        if self.api_url != routes.home:
            return routes.home if routes.is_down(self.api_url) else self.api_url
        region = create_region(method, path, body)
        if region is not None and routes.needs_regions(region):
            await routes.aread_regions(lambda: self._call(0, "GET", "/v1/regions", timeout=5.0))
        return routes.host_for(method, path, body)

    def _bind_namespaces(self) -> None:
        # The namespaces hold the client they were built with, so a client
        # addressed at another origin needs its own (see _for_origin).
        self.sandboxes = _AsyncSandboxes(self)
        self.templates = _AsyncTemplates(self)
        self.workers = _AsyncWorkers(self)
        self.regions = _AsyncRegions(self)
        self.health = _AsyncHealth(self)
        self.webhooks = _AsyncWebhooks(self)
        self.browsers = _AsyncBrowsers(self)
        self.snapshots = _AsyncSnapshots(self)
        self.secrets = _AsyncSecrets(self)
        self.runners = _AsyncRunners(self)
        self.auth = _AsyncAuth(self)
        self.volumes = _AsyncVolumes(self)
        self.apps = AsyncAppsAPI(self)

    async def __aenter__(self) -> "AsyncPlatinum":
        return self

    async def __aexit__(self, *a: object) -> None:
        await self._http.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    @classmethod
    async def from_oidc(cls, token: str, api_url: Optional[str] = None,
                        timeout: float = _DEFAULT_TIMEOUT,
                        transport: Optional[httpx.AsyncBaseTransport] = None,
                        retries: int = 3,
                        org_id: Optional[str] = None,
                        regional_routing: Optional[bool] = None) -> "AsyncPlatinum":
        """Async twin of :meth:`Platinum.from_oidc`."""
        async with cls(token="oidc-exchange", api_url=api_url, timeout=timeout,
                       transport=transport, retries=retries, regional_routing=regional_routing) as anon:
            minted = await anon.auth.oidc_exchange(token, org_id=org_id)
        return cls(token=minted["api_key"], api_url=api_url, timeout=timeout,
                   transport=transport, retries=retries, regional_routing=regional_routing)

    # ──────────── low-level request (escape hatch) ────────────
    async def request(self, method: str, path: str, *,
                      json: Optional[dict[str, Any]] = None,
                      query: Optional[Dict[str, Any]] = None,
                      content: Optional[Any] = None,
                      files: Optional[Dict[str, Any]] = None,
                      data: Optional[Dict[str, Any]] = None,
                      headers: Optional[Dict[str, str]] = None,
                      raw: bool = False,
                      raw_response: bool = False,
                      timeout: Optional[float] = None) -> Any:
        """Async twin of Platinum.request — same semantics and error mapping."""
        return await self._call(self._retries, method, path, json=json, query=query, content=content, files=files, data=data,
                                headers=headers, raw=raw, raw_response=raw_response, timeout=timeout)

    async def _request_once(self, method: str, path: str, **kw: Any) -> Any:
        """One attempt, never retried: for the SDK's own loops that already
        retry (volume uploads and commits), where the client's retries on
        top would multiply the waits. Not resent to the default host either; a
        failure still marks a regional host down, so the loop's next attempt
        goes there."""
        return await self._call(0, method, path, single=True, **kw)

    async def _request_strict(self, method: str, path: str, *, json: Optional[dict[str, Any]] = None,
                              query: Optional[Dict[str, Any]] = None,
                              timeout: Union[float, httpx.Timeout, None] = None, once: bool = False) -> Any:
        """As the sync client's: redirects only within the origin and only while
        sound, each hop retried on its own, and a change not sent again after a
        503 the server did not mark retryable. ``once``: nothing sent again."""
        tries = 0 if once else self._retries
        r = await self._call(tries, method, path, json=json, query=query, timeout=timeout,
                             strict=True, raw_response=True, single=once)
        seen = {_request_key(method, r.request.url)}
        hop_method, followed, body = method.upper(), 0, json
        while r.status_code in _REDIRECT_STATUSES:
            followed += 1
            nxt = _next_hop(method, path, r, seen, followed)
            # Dropped once a redirect turned the request into a GET; never restored.
            body = body if nxt.method == hop_method else None
            hop_method = nxt.method
            r = await self._call(tries, nxt.method, nxt.url.raw_path.decode("ascii"), json=body, timeout=timeout,
                                 strict=True, raw_response=True, single=once, pin_origin=_origin_of(nxt.url))
        return _answer(r)

    async def _call(self, tries: int, method: str, path: str, *,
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
            origin = await self._origin_for(routes, method, path, json) if routes is not None else self.api_url
        attempt = 0
        while True:
            try:
                try:
                    if anonymous:
                        req = self._http.build_request(method, origin + path, **kwargs)
                        req.headers.pop("authorization", None)
                        r = await self._http.send(req)
                    elif strict:
                        r = await self._http.request(method, origin + path, follow_redirects=False, **kwargs)
                    else:
                        r = await self._http.request(method, origin + path, **kwargs)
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
                        await runtime.asleep(wait)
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

    async def me(self) -> dict[str, Any]:
        """Identity + role of the current bearer token."""
        return cast("dict[str, Any]", await self.request("GET", "/v1/me"))


class _AsyncSnapshots:
    """Snapshots by their id alone. A durable snapshot (an organization
    setting) outlives its sandbox; these find and delete it after the sandbox
    is gone. Boot a new sandbox from one with ``await sandboxes.from_snapshot()``."""

    def __init__(self, c: "AsyncPlatinum"):
        self._c = c

    async def get(self, snapshot_id: str) -> dict[str, Any]:
        """GET /v1/sandboxes/snapshots/:id. ``sandbox_deleted`` says whether its sandbox is gone."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/sandboxes/snapshots/{_resource_id_segment(snapshot_id, 'sandbox snapshot id')}"))

    async def delete(self, snapshot_id: str) -> dict[str, Any]:
        """DELETE /v1/sandboxes/snapshots/:id: its row, its bill and its disk on the host."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/sandboxes/snapshots/{_resource_id_segment(snapshot_id, 'sandbox snapshot id')}"))


class _AsyncSandboxes:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
    async def create(self, *,
                     template: Optional[str] = None,
                     image: Optional[Union[Template, dict[str, Any]]] = None,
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
                     wait_timeout_ms: Optional[int] = None) -> "AsyncSandbox":
        """Async twin of sandboxes.create — same params and wait semantics.

        ``secrets``: org secrets this sandbox may spend, attached before it
        boots (max 16). See ``Platinum.sandboxes.create`` for the full
        contract — the egress a credential needs is derived and applied
        before first boot, nothing lands in the guest, and an unresolvable
        entry fails the create.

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
        if network is not None:
            body["network"] = serialize_network(network)
        if secrets is not None:
            body["secrets"] = [_serialize_secret_attach(e) for e in secrets]
        if volumes is not None:
            body["volumes"] = serialize_volume_mounts(volumes)
        return (await self._post_create(body, wait_for_running, wait_timeout_ms))[0]

    async def _post_create(self, body: Dict[str, Any], wait_for_running: bool,
                           wait_timeout_ms: Optional[int],
                           headers: Optional[Dict[str, str]] = None) -> "tuple[AsyncSandbox, dict[str, Any]]":
        """Async twin of ``_Sandboxes._post_create``."""
        query = None
        rpc_timeout = None
        effective_wait = 60_000
        if wait_for_running or wait_timeout_ms is not None:
            effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            rpc_timeout = effective_wait / 1000.0 + 30.0

        started = time.time()
        r = await self._c.request("POST", "/v1/sandboxes", json=body, query=query, timeout=rpc_timeout, headers=headers)
        sbx = AsyncSandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"), name=r.get("name"),
                           host_id=r.get("host_id"), exposed=r.get("exposed") or [])
        if query is not None and r.get("state") != "running":
            await sbx._wait_until("running", started + effective_wait / 1000.0, _WAIT_CONTINUE_INTERVAL,
                                  poll_past_deadline=False, last=r)
        return sbx, r
    async def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}"))

    async def connect(self, sandbox_id: str) -> "AsyncSandbox":
        """Fetch an existing sandbox by id and return a hydrated handle."""
        s = await self.get(sandbox_id)
        return AsyncSandbox(self._c._for_origin(s.get("api_url")), s["id"], state=s.get("state"), name=s.get("name"),
                            host_id=s.get("hostId"))

    async def from_snapshot(self, snapshot_id: str, *, wait_for_running: bool = False,
                            wait_timeout_ms: Optional[int] = None) -> "AsyncSandbox":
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
        r = await self._c.request("POST", "/v1/sandboxes/from-snapshot", json={"snapshot_id": snapshot_id},
                                  query=query, timeout=rpc_timeout)
        sbx = AsyncSandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"))
        if query is not None and r.get("state") != "running":
            await sbx._wait_until("running", started + effective_wait / 1000.0, _WAIT_CONTINUE_INTERVAL,
                                  poll_past_deadline=False, last=r)
        return sbx

    async def list(self, *, limit: int = 50, offset: int = 0,
                   state: Optional[str] = None, runtime: Optional[str] = None, worker: Optional[str] = None,
                 parent_id: Optional[str] = None,
                   roots_only: bool = False) -> dict[str, Any]:
        """List sandboxes (paginated). Returns ``{rows, total, has_more}``.

        ``parent_id`` narrows to that sandbox's direct children;
        ``roots_only=True`` narrows to top-level sandboxes. ``roots_only``
        wins, so passing both cannot produce a contradictory filter.
        """
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/sandboxes",
                                     query={"paginated": "true", "limit": limit,
                                            "offset": offset, "state": state, "runtime": runtime, "worker": worker,
                                            "parent_id": "none" if roots_only else parent_id}))
    # Annotated with typing.List, not the builtin: `list` is shadowed by the
    # list() method above it in this class body, and lowercase `list[...]` here
    # resolves to that method under mypy (--strict trips on it).
    async def children(self, sandbox_id: str) -> List[dict[str, Any]]:
        """The direct children of one sandbox.
        Raises ``NotFoundError`` for a sandbox you do not own, rather than
        returning an empty list.
        """
        return cast("List[dict[str, Any]]",
                    await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}/children"))
    async def iter(self, *, state: Optional[str] = None, page_size: int = 100) -> AsyncIterator[dict[str, Any]]:
        """Async-iterate ALL sandboxes (auto-pagination over list()):

            async for s in dn.sandboxes.iter(state="running"): ...
        """
        limit = min(page_size, 200)
        offset = 0
        while True:
            page = await self.list(limit=limit, offset=offset, state=state)
            rows = page.get("rows") or []
            for row in rows:
                yield row
            if not page.get("has_more") or not rows:
                return
            offset += len(rows)
    async def delete(self, sandbox_id: str) -> None:
        await self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}")

    async def rename(self, sandbox_id: str, name: Optional[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}", json={"name": name}))

    async def update(self, sandbox_id: str, *, name: Optional[str] = None,
               auto_resume: Optional[bool] = None,
               ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """PATCH /v1/sandboxes/:id. Fields left as ``None`` are unchanged.

        ``name`` sets the display label (``""`` clears it; 409 if another
        active sandbox uses it). ``auto_resume=False`` stops an inbound request
        to an exposed port from waking the sandbox while it is stopped; only
        ``start()``/``resume()`` bring it back. ``ttl_seconds`` sets a new hard
        lifetime counted from now (60..86400)."""
        body = _update_body(name, auto_resume, ttl_seconds)
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}", json=body))

class _AsyncRunnerCaches:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list(self) -> List[Dict[str, Any]]:
        """GET /v1/runners/caches — tag, size, last_used and versions of each."""
        return _to_runner_caches(await self._c.request("GET", "/v1/runners/caches"))

    async def delete(self, tag: str) -> None:
        """DELETE /v1/runners/caches/:tag — the cache and every version of it."""
        await self._c.request("DELETE", f"/v1/runners/caches/{_cache_tag_segment(tag)}")


class _AsyncRunners:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
        self.caches = _AsyncRunnerCaches(client)

    async def create(self, *, size: str,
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
        """Async twin of ``runners.create``; ``runner.sandbox`` is an AsyncSandbox."""
        body = _runner_create_body(size, image, caches, ttl_seconds,
                                   {"name": name, "region": region, "env": env,
                                    "ssh_keys": ssh_keys, "metadata": metadata})
        headers = _idempotency_headers(idempotency_key)
        sbx, r = await self._c.sandboxes._post_create(body, wait_for_running, wait_timeout_ms, headers)
        expires_at, info = _runner_info(r, size, image)
        return Runner(r["id"], r.get("state"), expires_at, info, sbx, replayed=r.get("replayed") is True)

    async def finish(self, runner_id: str, *, success: bool) -> Dict[str, Any]:
        """Async twin of ``runners.finish``."""
        try:
            return cast("Dict[str, Any]", await self._c.request(
                "POST", f"/v1/sandboxes/{_resource_id_segment(runner_id, 'runner id')}/runner/finish",
                json=_finish_body(success), timeout=max(self._c._timeout, _RUNNER_FINISH_TIMEOUT)))
        except PlatinumError as e:
            verdict = _finish_verdict(e)
            if verdict is None:
                raise
            return verdict

    async def delete(self, runner_id: str) -> None:
        """Async twin of ``runners.delete``."""
        await self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(runner_id, 'runner id')}")


class _AsyncAuth:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def oidc_exchange(self, token: str, *, org_id: Optional[str] = None) -> Dict[str, Any]:
        """Async twin of ``auth.oidc_exchange``."""
        return cast("Dict[str, Any]", await self._c._call(
            self._c._retries, "POST", "/v1/auth/oidc/exchange", json=_oidc_body(token, org_id), anonymous=True))


class _AsyncTemplates:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
    async def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request("GET", "/v1/templates"))

    async def get(self, template_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}"))
    async def delete(self, template_id: str) -> None:
        await self._c.request("DELETE", f"/v1/templates/{_resource_id_segment(template_id, 'template id')}")

    async def build(self, template: Template, name: str, version: str = "1.0.0", *,
                    default_cpu: int = 1, default_ram_mb: int = 512,
                    default_disk_gb: int = 2, size_mb: int = 1024,
                    wait_ms: int = 5 * 60_000) -> dict[str, Any]:
        """Async twin of Template.build(dn, ...) — POST /v1/templates/from-spec
        and poll until the template leaves 'building'. Raises
        PlatinumTimeoutError when ``wait_ms`` expires (build continues
        server-side); ``wait_ms=0`` fire-and-forget."""
        spec = template.to_spec(name, version, default_cpu=default_cpu,
                                default_ram_mb=default_ram_mb,
                                default_disk_gb=default_disk_gb, size_mb=size_mb)
        queued = await self._c.request("POST", "/v1/templates/from-spec", json=spec)
        tid = queued["id"]
        if wait_ms == 0:
            return {"id": tid, "name": name, "state": "building"}
        deadline = time.time() + wait_ms / 1000.0
        while time.time() < deadline:
            for t in await self.list():
                if t.get("id") == tid and t.get("state") in ("ready", "failed"):
                    # List rows strip buildLogs — fetch the detail row for logs/hash.
                    detail = t
                    try:
                        got = await self.get(tid)
                        if isinstance(got, dict):
                            detail = got
                    except PlatinumError:
                        pass
                    return {"id": tid, "name": name, "state": t["state"],
                            "build_logs": detail.get("buildLogs") or detail.get("build_logs"),
                            "content_hash": detail.get("contentHash") or detail.get("content_hash")}
            await asyncio.sleep(3.0)
        raise PlatinumTimeoutError(
            {"id": tid, "name": name, "state": "building"},
            f"templates.build: template {tid} still building after {wait_ms}ms "
            f"(build continues server-side; poll templates.get('{tid}'))")

class _AsyncSecrets:
    """Org secrets — async twin of Platinum.secrets. Same contracts: the value
    goes in once and is never returned, ``allow`` is exact hostnames only and
    IS the security boundary, and editing the routing decision needs
    ``secrets:use`` on top of ``secrets:write``."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, name: str, value: str, *, allow: List[str],
                     headers: Optional[List[str]] = None,
                     description: Optional[str] = None,
                     on_echo: Optional[str] = None,
                     mode: Optional[str] = None) -> dict[str, Any]:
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
        return _to_secret(await self._c.request("POST", "/v1/secrets", json=body))
    async def list(self, *, limit: Optional[int] = None,
                   cursor: Optional[str] = None) -> dict[str, Any]:
        return _to_secret_page(await self._c.request("GET", "/v1/secrets",
                                                     query={"limit": limit, "cursor": cursor}))

    async def get(self, secret_id: str) -> dict[str, Any]:
        raw = await self._c.request("GET", f"/v1/secrets/{_secret_path(secret_id)}")
        out = _to_secret(raw)
        bindings = (raw or {}).get("bindings") if isinstance(raw, dict) else None
        out["bindings"] = [_to_binding(b) for b in bindings] if isinstance(bindings, list) else []
        return out
    async def update(self, secret_id: str, *, name: Optional[str] = None,
                     description: Optional[str] = None,
                     allow: Optional[List[str]] = None, headers: Optional[List[str]] = None,
                     on_echo: Optional[str] = None) -> dict[str, Any]:
        """``name``/``description`` are plain metadata; editing ``allow``/
        ``headers``/``on_echo`` reseals the value at a new generation."""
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
        return _to_secret(await self._c.request(
            "PATCH", f"/v1/secrets/{_secret_path(secret_id)}", json=body))
    async def rotate(self, secret_id: str, value: str) -> dict[str, Any]:
        return _to_secret(await self._c.request(
            "POST", f"/v1/secrets/{_secret_path(secret_id)}/versions", json={"value": value}))
    async def delete(self, secret_id: str) -> dict[str, Any]:
        r = await self._c.request("DELETE", f"/v1/secrets/{_secret_path(secret_id)}")
        r = r if isinstance(r, dict) else {}
        return {"id": _str(r.get("id")) or secret_id, "name": _str(r.get("name")),
                "deleted": r.get("deleted") is not False,
                "value_erased": r.get("value_erased") is True}

    async def bind(self, sandbox_id: str, secret: str, env_name: Optional[str] = None, *,
                   alias: Optional[str] = None) -> dict[str, Any]:
        """Give exactly one of ``env_name`` (positional) or ``alias``
        (keyword) — same contract as ``Platinum.secrets.bind``, mirrored."""
        if alias is not None and env_name is not None and alias != env_name:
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
        return _to_binding(await self._c.request("POST", "/v1/secrets/bindings", json={
            "sandbox_id": sandbox_id, "secret": secret, "alias": resolved, "env_name": resolved}))

    async def unbind(self, binding_id: str) -> dict[str, Any]:
        """CHECK ``["warning"]`` ON THE RESULT — present when the revoke landed
        but the host rejected the re-pushed egress policy, which leaves the
        sandbox's requests to the allowed hostname failing closed. Shared
        projection with the sync client (``_to_binding``)."""
        return _to_binding(await self._c.request(
            "DELETE", f"/v1/secrets/bindings/{_secret_path(binding_id)}"))

class _AsyncBrowserRecordings:
    """Session recordings of a browser created with ``record=True``: each running period as an
    H.264 MP4 of the tab the agent was on."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list(self, browser_id: str, limit: Optional[int] = None, before: Optional[str] = None) -> dict[str, Any]:
        """``{rows, has_more}``, newest first. ``before`` (a ``started_at``) pages back."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings", query={"limit": limit, "before": before}))

    async def get(self, browser_id: str, recording_id: str) -> dict[str, Any]:
        """One recording, with ``url``: the MP4, playable without a credential until
        ``url_expires_at`` (byte ranges are served). ``None`` until anything of it is stored."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings/{_resource_id_segment(recording_id, 'recording id')}"))

    async def delete(self, browser_id: str, recording_id: str) -> dict[str, Any]:
        """Erases it now: its key, then its stored chunks."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/recordings/{_resource_id_segment(recording_id, 'recording id')}"))


class _AsyncBrowserHandoff:
    """A person takes the browser for a while (2FA, a CAPTCHA), then hands it back.
    While a handoff is active, connections made with the browser's CDP URL (the agent's) lose
    what would race the person: ``block="input"`` (default) refuses Input, navigation,
    tab and dialog commands; ``block="all"`` refuses everything but what keeps the
    browser responsive. Each refusal is a CDP error naming the handoff."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def start(self, browser_id: str, instructions: Optional[str] = None,
              timeout_seconds: Optional[int] = None, block: Optional[str] = None) -> dict[str, Any]:
        """A control link for the person (``url``, ``cdp_url``) and the ``handoff``.
        One at a time: a second answers 409 ``handoff_active``. It ends by
        ``complete``, by the person's Done on the page, or after ``timeout_seconds``."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/handoff",
            json=_compact({"instructions": instructions, "timeout_seconds": timeout_seconds, "block": block})))

    async def get(self, browser_id: str) -> dict[str, Any]:
        """``{"handoff": ...}`` from the browser (``GET /v1/browsers/{id}``): the active handoff,
        or the last to end; ``None`` when none."""
        b = cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}"))
        return {"handoff": b.get("handoff")}

    async def complete(self, browser_id: str, result: Optional[str] = None,
                 note: Optional[str] = None) -> dict[str, Any]:
        """Ends the active handoff (``result`` ``"done"`` or ``"failed"``) and lets the agent go.
        409 ``no_active_handoff`` when none is active."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/handoff/complete",
            json=_compact({"result": result, "note": note})))


class _AsyncBrowserDownloads:
    """What the browser's pages downloaded. The browser sets this up itself: every file a page
    downloads (a link, a form, script), whichever CDP client drives it, lands in its downloads
    directory and stays there through pause and resume until deleted. At most 256 MiB a file,
    and 1 GiB and 1000 files in all, are kept."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list(self, browser_id: str) -> dict[str, Any]:
        """``{downloads: [{name, size, mime, created_at, sha256}], running: [{name, received_bytes,
        total_bytes, started_at}], total_bytes, max_file_bytes, max_total_bytes, max_files, truncated}``,
        newest first. A running download counts toward the caps; one without progress for 3 minutes is
        cancelled, and ``delete`` of its name cancels it. Needs a running browser and
        ``browsers:write`` (a site picks the names). A browser started from a sealed profile with
        full CDP refuses it (403 ``profile_sealed``)."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads"))

    async def read(self, browser_id: str, name: str, timeout: Optional[float] = None) -> bytes:
        """One download's bytes, whole. Needs ``browsers:write`` (a file's bytes are page content)."""
        return cast("bytes", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads/{_file_name_segment(name)}",
            raw=True, timeout=timeout))

    async def delete(self, browser_id: str, name: str) -> dict[str, Any]:
        """``{"name", "deleted": True}``; with no file of that name, the running downloads of that name
        are cancelled: ``{"name", "cancelled": n}``."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/downloads/{_file_name_segment(name)}"))


class _AsyncBrowserUploads:
    """Files put into the browser for a page to upload. ``create`` answers with ``path``, the
    file's place in the browser: put it on a file input with ``browsers.set_file_input`` (or
    CDP ``DOM.setFileInputFiles``, Puppeteer's ``uploadFile(path)``). At most 100 MiB a file
    and 1 GiB in all."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, browser_id: str, name: str, body: _Bytes, timeout: Optional[float] = None) -> dict[str, Any]:
        """``{name, path, size, sha256, mime, created_at}``. A file of the same name is replaced.
        ``name`` is one file name: no slash, no leading dot."""
        _file_name_segment(name)  # a name the server refuses is refused here, before the bytes are sent
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads",
            query={"name": name}, content=body, headers={"content-type": "application/octet-stream"}, timeout=timeout))

    async def list(self, browser_id: str) -> dict[str, Any]:
        """``{uploads: [{name, path, size, mime, created_at, sha256}], total_bytes, ...}``, newest first."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads"))

    async def delete(self, browser_id: str, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/uploads/{_file_name_segment(name)}"))


class _AsyncBrowsers:
    """Headless Chromium with a persistent profile, driven over CDP. Off until
    the operator enables it; every call 404s while it is off."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
        self.profiles = _AsyncBrowserProfiles(client)
        self.recordings = _AsyncBrowserRecordings(client)
        self.signing_keys = _AsyncBrowserSigningKeys(client)
        self.downloads = _AsyncBrowserDownloads(client)
        self.uploads = _AsyncBrowserUploads(client)
        self.extensions = _AsyncBrowserExtensions(client)
        self.credentials = _AsyncBrowserCredentials(client)

    async def create(self, name: Optional[str] = None, idle_timeout_minutes: Optional[int] = None,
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
        return cast("dict[str, Any]", await self._c.request(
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

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None,
             metadata: Optional[Dict[str, str]] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``. ``metadata`` keeps the browsers whose tags hold every pair."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers", query={"limit": limit, "offset": offset, **_metadata_query(metadata)}))

    async def get(self, browser_id: str) -> dict[str, Any]:
        """One browser. Carries ``usage``: an estimate of what it has used and cost since it was
        created, and ``expires_at`` when it has a ``max_duration_minutes``."""
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}"))

    async def limits(self) -> dict[str, Any]:
        """The organization's running browsers against how many its pool fits, in this region,
        the idle timeout a create that names none gets, and ``prices``: dollars per GiB through
        the managed proxy (``residential_gib_usd``, both directions) on top of egress
        (``egress_gib_usd``)."""
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/browsers/limits"))

    async def pause(self, browser_id: str) -> dict[str, Any]:
        """Closes every CDP WebSocket."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/pause", json={}, timeout=_browser_wait(self._c)))

    async def resume(self, browser_id: str) -> dict[str, Any]:
        """Returns once CDP is ready again, with a fresh ``cdp_url``."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/resume", json={}, timeout=_browser_wait(self._c)))

    async def delete(self, browser_id: str) -> dict[str, Any]:
        """Deletes the profile permanently. A ``persist`` browser saves into its profile first."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}", timeout=_browser_wait(self._c)))

    async def events(self, browser_id: str, limit: Optional[int] = None, cursor: Optional[str] = None,
                     since: Any = None) -> dict[str, Any]:
        """This browser's lifecycle events of the last 7 days, oldest first:
        ``{"rows", "has_more", "next_cursor", "retention_days"}``. Pass ``next_cursor`` back as
        ``cursor``. ``since`` (ISO 8601 string or datetime) starts from that time."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/events",
            query={"limit": limit, "cursor": cursor, "since": since.isoformat() if hasattr(since, "isoformat") else since}))

    async def all_events(self, limit: Optional[int] = None, cursor: Optional[str] = None,
                         since: Any = None) -> dict[str, Any]:
        """Every browser's lifecycle events of the last 7 days, oldest first. Same page shape as ``events``."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers/events",
            query={"limit": limit, "cursor": cursor, "since": since.isoformat() if hasattr(since, "isoformat") else since}))

    async def captcha_solve(self, browser_id: str, type: Optional[str] = None, action: Optional[str] = None) -> dict[str, Any]:
        """Solve the CAPTCHAs open in the browser's pages now (``type`` picks one kind; ``action`` is
        for reCAPTCHA v3, whose token comes back). Billed per success. Returns ``{"captchas": [...]}``."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/captcha/solve",
            json=_compact({"type": type, "action": action}), timeout=150.0))

    async def captcha(self, browser_id: str, limit: Optional[int] = None) -> dict[str, Any]:
        """What the browser solved, passed and spent: ``{settings, totals, solves}``, newest first."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/captcha", query={"limit": limit}))

    async def cdp_url(self, browser_id: str, ttl_seconds: Optional[int] = None,
                rotate: Optional[bool] = None) -> dict[str, Any]:
        """Mint a CDP URL (a credential). Works while paused; connecting then wakes the browser."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/cdp-url",
            json=_compact({"ttl_seconds": ttl_seconds, "rotate": rotate})))

    async def login(self, browser_id: str, credential: str) -> dict[str, Any]:
        """Sign the browser in with one of its credentials (by name or id). The browser types the
        username, the password and a TOTP code in a tab no CDP client can see, starting at the
        credential's own login_url, on its exact origins only, and the session's cookies become the browser's. Answers
        ``{status, credential_id, origin, typed, steps, cookies, duration_ms}``; ``status`` is
        ``logged_in``, ``no_login_form``, ``login_failed``, ``needs_code``, ``other_origin``, ``insecure``,
        ``unexpected_form`` or ``cross_origin_form``."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/login",
            json={"credential": credential}, timeout=_browser_wait(self._c)))

    async def attach_credentials(self, browser_id: str, credentials: List[str]) -> dict[str, Any]:
        """Let the browser sign in with more credentials (names or ids)."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/credentials", json={"credentials": credentials}))

    async def detach_credential(self, browser_id: str, credential: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/credentials/{_resource_id_segment(credential, 'credential')}"))

    async def save_profile(self, browser_id: str, profile_id: str, format: Optional[str] = None,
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
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/save-profile",
            json=_compact({"profile_id": profile_id, "format": format, "service_worker_cache": service_worker_cache,
                           "require_origins": require_origins, "min_cookies": min_cookies}),
            timeout=_browser_wait(self._c)))

    async def load_profile(self, browser_id: str, profile_id: str) -> dict[str, Any]:
        """Load a profile into this running browser, replacing what it stores: a state replaces its
        cookies and localStorage; a full profile its whole profile directory, which restarts its
        Chromium (``chromium_restarted``: open tabs close, CDP connections drop). A ``persist``
        browser loads only its own profile. Answers with the profile's counts, not values."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/load-profile",
            json={"profile_id": profile_id}, timeout=_browser_wait(self._c)))

    async def live_url(self, browser_id: str, mode: Optional[str] = None,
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
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/live-url",
            json=_compact({"mode": mode, "ttl_seconds": ttl_seconds,
                           "allowed_origins": allowed_origins, "allow_subdomains": allow_subdomains})))

    async def revoke_live_url(self, browser_id: str, link_id: str) -> dict[str, Any]:
        """New connections on the link are refused, and open ones close."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/{_resource_id_segment(browser_id, 'browser id')}/live-url/{_resource_id_segment(link_id, 'live link id')}"))

    @property
    def handoff(self) -> "_AsyncBrowserHandoff":
        """Hand the browser to a person and back: ``start``, ``get``, ``complete``."""
        return _AsyncBrowserHandoff(self._c)

    async def set_file_input(self, cdp: Any, selector: str, paths: Union[str, List[str]]) -> None:
        """Put files the browser holds (``uploads.create``'s ``path``) on the file input ``selector``
        matches, over a CDP session you hold on the page: Playwright's
        ``page.context.new_cdp_session(page)`` (async API). Sends ``DOM.setFileInputFiles``, which a
        restricted browser takes for uploaded files only. The page sees the files as if a person
        had chosen them."""
        files = [paths] if isinstance(paths, str) else list(paths)
        doc = await cdp.send("DOM.getDocument", {"depth": 0})
        found = await cdp.send("DOM.querySelector", {"nodeId": doc["root"]["nodeId"], "selector": selector})
        if not found.get("nodeId"):
            raise ValueError(f"no element matches {selector!r}")
        await cdp.send("DOM.setFileInputFiles", {"nodeId": found["nodeId"], "files": files})


class _AsyncBrowserProfiles:
    """Saved browser profiles. A profile holds live session cookies: treat it as a credential."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, name: Optional[str] = None, exportable: Optional[bool] = None,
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
        return cast("dict[str, Any]", await self._c.request(
            "POST", "/v1/browsers/profiles",
            json=_compact({"name": name, "format": format, "exportable": exportable, "metadata": metadata, "external_id": external_id})))

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None,
             metadata: Optional[Dict[str, str]] = None, external_id: Optional[str] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``. ``metadata`` keeps the profiles whose tags hold every pair;
        ``external_id`` keeps the one profile with it."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers/profiles",
            query={"limit": limit, "offset": offset, "external_id": external_id, **_metadata_query(metadata)}))

    async def find_by_external_id(self, external_id: str) -> Optional[dict[str, Any]]:
        """The profile with this external_id, or None: one ``list(external_id=...)`` read."""
        if not isinstance(external_id, str) or not external_id:
            raise ValueError("find_by_external_id: give a non-empty external_id")
        page = cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers/profiles", query={"external_id": external_id, "limit": 1}))
        rows = page.get("rows") or []
        return cast("dict[str, Any]", rows[0]) if rows else None

    async def get(self, profile_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}"))

    async def upload_archive(self, profile_id: str, archive: bytes) -> dict[str, Any]:
        """A new version of a full profile from a tar.zst of a Chromium user-data-dir
        (``tar -C <dir> -cf - . | zstd``). Checked whole before it is kept."""
        return cast("dict[str, Any]", await self._c.request(
            "PUT", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/archive",
            content=archive, headers={"content-type": "application/zstd"}, timeout=_browser_wait(self._c)))

    async def download_archive(self, profile_id: str) -> bytes:
        """The current version's tar.zst (a credential). A sealed profile refuses it (403 ``profile_sealed``)."""
        return cast(bytes, await self._c.request(
            "GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/archive",
            raw=True, timeout=_browser_wait(self._c)))

    async def versions(self, profile_id: str) -> dict[str, Any]:
        """The kept versions of a full profile, newest first: ``{id, format, current, versions}``."""
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/versions"))

    async def rollback(self, profile_id: str, version: int) -> dict[str, Any]:
        """Make a kept version the one browsers load."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/rollback", json={"version": version}))

    async def release_lease(self, profile_id: str) -> dict[str, Any]:
        """Take the profile back from the browser that holds it
        (``exclusive_browser_id``); that browser saves nothing more into it."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/lease"))

    async def usage(self, profile_id: str) -> dict[str, Any]:
        """What the browsers started from the profile sent, through the residential proxy too:
        ``{browsers, egress_bytes, residential_bytes, estimated_cost_usd, breakdown_usd}`` over this
        region's browsers, deleted ones included. Needs the organization's browserAccounts grant
        (403 ``browser_accounts_not_enabled`` without it)."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/usage"))

    async def update(self, profile_id: str, exportable: Optional[bool] = None,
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
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}", json=body))

    async def delete(self, profile_id: str) -> dict[str, Any]:
        """Browsers started from it keep what they loaded."""
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}"))

    async def upload(self, profile_id: str, state: dict[str, Any]) -> dict[str, Any]:
        """Replace the state with a Playwright storageState (at most 4 MiB)."""
        return cast("dict[str, Any]", await self._c.request(
            "PUT", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/state", json=state))

    async def download(self, profile_id: str) -> dict[str, Any]:
        """The state, ready for ``new_context(storage_state=...)``. A sealed profile refuses it
        (403 ``profile_sealed``)."""
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/profiles/{_resource_id_segment(profile_id, 'profile id')}/state"))


class _AsyncBrowserExtensions:
    """Your organization's Chrome extensions. Load them into a browser:
    ``browsers.create(extensions=[ext["id"]])``."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def upload(self, data: bytes, name: Optional[str] = None,
               allow_permissions: Optional[List[str]] = None) -> dict[str, Any]:
        """A CRX or a zip of an unpacked extension (manifest_version 3), at most 10 MiB.
        ``allow_permissions`` names the dangerous permissions you allow it (``debugger``,
        ``nativeMessaging``, ``proxy``, ``privacy``); one asked for and not allowed refuses the
        upload (400 ``extension_permission_refused``)."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", "/v1/browsers/extensions", content=bytes(data),
            headers={"content-type": "application/octet-stream"},
            query={"name": name, "allow_permissions": ",".join(allow_permissions) if allow_permissions else None}))

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page, newest first: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers/extensions", query={"limit": limit, "offset": offset}))

    async def get(self, extension_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/extensions/{_resource_id_segment(extension_id, 'extension id')}"))

    async def delete(self, extension_id: str) -> dict[str, Any]:
        """Browsers created with it keep their copy."""
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/browsers/extensions/{_resource_id_segment(extension_id, 'extension id')}"))


class _AsyncBrowserCredentials:
    """Logins your browsers sign in with (``browsers.login``): a username, a password and an
    optional TOTP secret for exact https origins. They are write-only: reads show the name,
    the origins, the login URL and ``has_totp``, never a value."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, name: str, origins: List[str], username: str, password: str,
               totp_secret: Union[str, dict[str, Any], None] = None, login_url: Optional[str] = None) -> dict[str, Any]:
        """``origins`` are exact https origins (``https://host[:port]``, no wildcard). ``totp_secret``
        is the base32 secret shown beside a QR code, an ``otpauth://totp/`` URI, or
        ``{"secret", "digits", "period", "algorithm"}``."""
        return cast("dict[str, Any]", await self._c.request("POST", "/v1/browsers/credentials", json=_compact({
            "name": name, "origins": origins, "login_url": login_url, "username": username, "password": password, "totp_secret": totp_secret})))

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/browsers/credentials", query={"limit": limit, "offset": offset}))

    async def get(self, credential: str) -> dict[str, Any]:
        """By name or id."""
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}"))

    async def update(self, credential: str, *, name: Optional[str] = None, origins: Optional[List[str]] = None,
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
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}", json=body))

    async def delete(self, credential: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/browsers/credentials/{_resource_id_segment(credential, 'credential')}"))


class _AsyncBrowserSigningKeys:
    """Your organization's own Web Bot Auth signing keys (Ed25519). Reads show the public key
    only; a private key is stored sealed and never returned. Sign with one:
    ``browsers.create(web_bot_auth={"key_id": key["id"]})``."""
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, name: Optional[str] = None, signature_agent: Optional[str] = None,
               private_key: Union[str, dict[str, Any], None] = None) -> dict[str, Any]:
        """Generate a key, or upload ``private_key`` (PKCS#8 PEM text, or a JWK with
        ``kty="OKP"``, ``crv="Ed25519"`` and ``d``). ``signature_agent`` is your own
        directory URL; omitted, Platinum hosts a directory for your organization."""
        return cast("dict[str, Any]", await self._c.request("POST", "/v1/browsers/signing-keys", json=_compact(
            {"name": name, "signature_agent": signature_agent, "private_key": private_key})))

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        """One page: ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", await self._c.request(
            "GET", "/v1/browsers/signing-keys", query={"limit": limit, "offset": offset}))

    async def get(self, key_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}"))

    async def rotate(self, key_id: str, overlap_seconds: Optional[int] = None,
               private_key: Union[str, dict[str, Any], None] = None) -> dict[str, Any]:
        """A new key beside this one, which keeps signing until ``overlap_seconds`` pass (default 86400)."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}/rotate",
            json=_compact({"overlap_seconds": overlap_seconds, "private_key": private_key})))

    async def delete(self, key_id: str) -> dict[str, Any]:
        """Browsers using it move to the newest key of its rotation line, or stop signing."""
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/browsers/signing-keys/{_resource_id_segment(key_id, 'signing key id')}"))


class _AsyncRegions:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
    async def list(self) -> list[dict[str, Any]]:
        """Regions with at least one ready host: ``{region, label, gpuAvailable, api_url}``
        (see ``_Regions.list``)."""
        return cast("list[dict[str, Any]]", await self._c.request("GET", "/v1/regions"))

class _AsyncHealth:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
    async def check(self) -> dict[str, Any]:
        """``status`` and ``ts``, plus ``version`` (``git:<sha>``) and ``commit`` (the sha, or None) of the build that answered."""
        return cast("dict[str, Any]", await self._c.request("GET", "/health"))

class _AsyncWebhooks:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
    async def create(self, url: str, secret: Optional[str] = None,
                     events: Optional[List[str]] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", "/v1/webhooks",
                                     json=_compact({"url": url, "secret": secret, "events": events})))

    async def list(self, limit: Optional[int] = None, offset: Optional[int] = None) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request(
            "GET", "/v1/webhooks", query={"limit": limit, "offset": offset}))

    async def update(self, webhook_id: str, enabled: Optional[bool] = None,
                     url: Optional[str] = None, events: Optional[List[str]] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("PATCH", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}",
                                     json=_compact({"enabled": enabled, "url": url, "events": events})))
    async def delete(self, webhook_id: str) -> None:
        await self._c.request("DELETE", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}")

    async def test(self, webhook_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/test", json={}))
    async def deliveries(self, webhook_id: str, status: Optional[str] = None,
                         limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries",
                                     query={"status": status, "limit": limit, "offset": offset}))

    async def retry_delivery(self, webhook_id: str, delivery_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/webhooks/{_resource_id_segment(webhook_id, 'webhook id')}/deliveries/{_resource_id_segment(delivery_id, 'delivery id')}/retry", json={}))

# ───────────────────────── sandbox handle ─────────────────────────

class AsyncSandbox:
    def __init__(self, client: AsyncPlatinum, sandbox_id: str, *,
                 state: Optional[str] = None, name: Optional[str] = None,
                 host_id: Optional[str] = None,
                 exposed: Optional[list[dict[str, Any]]] = None):
        self._c = client
        self.id = sandbox_id
        self.name = name
        self.host_id = host_id
        self.exposed: list[dict[str, Any]] = exposed or []
        self.files = _AsyncSandboxFiles(self)
        self.secrets = _AsyncSandboxSecrets(self)
        # Managed processes — async twin of Sandbox.process.
        self.process = _AsyncSandboxProcesses(self)
        self.agents = _AsyncSandboxAgents(self)
        self.volumes = _AsyncSandboxVolumes(self)

    def exposed_url(self, port: int) -> Optional[str]:
        for e in self.exposed:
            if e.get("port") == port:
                return cast("Optional[str]", e.get("url"))
        return None

    def __repr__(self) -> str:
        return f"<AsyncSandbox id={self.id}>"
    # ── lifecycle ──
    async def refresh(self) -> dict[str, Any]:
        s = await self._c.sandboxes.get(self.id)
        self.host_id = s.get("hostId", self.host_id)
        self.name = s.get("name")
        return s

    async def wait_running(self, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        return await self.wait_state("running", timeout=timeout, interval=interval)
    async def wait_state(self, target: str, timeout: float = 30.0, interval: float = 0.25) -> dict[str, Any]:
        """Async twin of ``Sandbox.wait_state``. Each poll is bounded by the
        time left (and cancelled at the deadline), so the whole wait is bounded
        by ``timeout``; cancelling the awaiting task stops it at once."""
        return await self._wait_until(target, time.time() + timeout, interval, fail_fast_settled=True)
    async def _wait_until(self, target: str, deadline: float, interval: float, *,
                          poll_past_deadline: bool = True,
                          fail_fast_settled: bool = False,
                          last: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """See ``Sandbox._wait_until``."""
        if target == "paused":
            target = "stopped"  # a paused sandbox is reported as stopped
        path = f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}"
        first = True
        while True:
            left = deadline - time.time()
            if left <= 0 and not (first and poll_past_deadline):
                break
            first = False
            poll = self._c.request("GET", path, timeout=_poll_timeout(self._c._http, left))
            try:
                # wait_for hard-cancels the poll at the deadline even if the
                # transport would not time out on its own.
                s = cast("dict[str, Any]", await (asyncio.wait_for(poll, left) if left > 0 else poll))
            except (PlatinumTimeoutError, asyncio.TimeoutError):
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
            await asyncio.sleep(interval)
        last = last or {}
        raise PlatinumTimeoutError(last, _wait_timeout_message(self.id, target, last))

    async def delete(self) -> None:
        await self._c.sandboxes.delete(self.id)
    async def kill(self) -> None:
        """Alias of delete()."""
        await self.delete()
    async def pause(self, wait_timeout_ms: int = 30_000) -> None:
        """Pause the sandbox (alias of stop(): memory and disk are kept) and
        return once it has settled. A paused sandbox reports state 'stopped';
        bring it back with resume() or start()."""
        r = await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/pause", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_timeout_ms},
            timeout=wait_timeout_ms / 1000.0 + 30.0)
        if not isinstance(r, dict) or r.get("state") != "stopped":
            await self.wait_state("stopped", timeout=wait_timeout_ms / 1000.0)

    async def resume(self, wait_timeout_ms: int = 30_000) -> None:
        """Resume a paused sandbox (alias of start(): memory and disk come back)
        and return once it is running, as pause() returns once it is stopped. A
        command sent right after resume() reaches a running sandbox instead of
        a 409 sandbox_not_running. One budget covers the server's hold and the
        polls after it, as in start(). Restoring an archived sandbox can take
        longer than the 30 s default: pass a larger ``wait_timeout_ms``."""
        started = time.time()
        r = await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resume", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_timeout_ms},
            timeout=wait_timeout_ms / 1000.0 + 30.0)
        if isinstance(r, dict) and r.get("state") == "running":
            return
        await self._wait_until("running", started + wait_timeout_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                             poll_past_deadline=False, last=r)

    async def stop(self, wait_for_stopped: bool = False,
                   wait_timeout_ms: Optional[int] = None,
                   memory: Optional[str] = None) -> dict[str, Any]:
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        started = time.time()
        r = cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/stop",
            json={"memory": memory} if memory else {},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))
        if not wait or (isinstance(r, dict) and r.get("state") == "stopped"):
            return r
        s = await self._wait_until("stopped", started + wait_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                                   poll_past_deadline=False, last=r)
        return _settled(r, s, self.id)

    async def start(self, wait_for_running: bool = False,
                    wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        started = time.time()
        r = cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))
        if not wait or (isinstance(r, dict) and r.get("state") == "running"):
            return r
        s = await self._wait_until("running", started + wait_ms / 1000.0, _WAIT_CONTINUE_INTERVAL,
                                   poll_past_deadline=False, last=r)
        return _settled(r, s, self.id)
    async def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
                     disk_gb: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resize",
                                     json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    async def fork(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/fork", json={}))

    async def clone(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/clone",
                                     json=_compact({"snapshot_id": snapshot_id})))

    async def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                       clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Async twin of Sandbox.snapshot — see its docstring for semantics."""
        if name is not None:
            _warn_deprecated(_SNAPSHOT_NAME_DEPRECATED)
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshot",
                                     json=_compact({"scrub_env": scrub_env,
                                                    "clear_tmp": clear_tmp,
                                                    "clear_ssh_keys": clear_ssh_keys})))

    async def list_snapshots(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots"))

    async def delete_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}"))

    async def restore(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore",
                                     json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    async def restore_from_backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/restore-from-backup", json={}))

    async def archive(self) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/archive", json={})
    async def rename(self, name: Optional[str]) -> dict[str, Any]:
        s = await self._c.sandboxes.rename(self.id, name)
        self.name = s.get("name")
        return s

    async def set_auto_resume(self, enabled: bool) -> dict[str, Any]:
        """Whether an inbound request to an exposed port may wake this sandbox
        while it is stopped. Off = only ``start()``/``resume()`` bring it back."""
        return await self._c.sandboxes.update(self.id, auto_resume=enabled)
    async def create_key(self, name: Optional[str] = None, expires_at: Any = None) -> dict[str, Any]:
        """Async twin of Sandbox.create_key — see its docstring for semantics."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys",
            json=_key_body(name, expires_at)))

    async def list_keys(self) -> list[dict[str, Any]]:
        """Async twin of Sandbox.list_keys."""
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys")
        return list((r or {}).get("keys") or [])

    async def revoke_key(self, key_id: str) -> dict[str, Any]:
        """Async twin of Sandbox.revoke_key."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/keys/"
                      f"{_resource_id_segment(key_id, 'key id')}"))

    async def set_env(self, env: Dict[str, Optional[str]]) -> dict[str, Any]:
        """Async twin of Sandbox.set_env — see its docstring for semantics."""
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/env", json={"env": env}))

    async def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/backup", json={}))

    # ── exec / run-code ──
    async def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000, resume: bool = False) -> ExecResult:
        # Sent as asked; the API clamps an over-budget deadline and reports it
        # on the response (see MAX_EXEC_TIMEOUT_MS).
        r = await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/exec{_resume_query(resume)}",
                                  json={"cmd": cmd, "timeout_ms": timeout_ms},
                                  timeout=timeout_ms / 1000.0 + 10.0 + _resume_slack_s(resume))
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))
    async def sh(self, script: str, timeout_ms: int = 30_000, resume: bool = False) -> ExecResult:
        return await self.exec(["sh", "-c", script], timeout_ms=timeout_ms, resume=resume)

    async def run_code(self, code: str, lang: Optional[str] = None,
                       timeout_ms: int = 30_000, resume: bool = False,
                       context: Optional[str] = None, reset: bool = False) -> ExecResult:
        """Async twin of Sandbox.run_code — see its docstring for semantics."""
        body = _run_code_body(code, lang, timeout_ms, context, reset)
        r = await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/run-code{_resume_query(resume)}",
                                  json=body, timeout=timeout_ms / 1000.0 + 10.0 + _resume_slack_s(resume))
        return _run_code_result(r)
    # ── networking ──
    async def expose(self, port: int, public: Optional[bool] = None,
                     ttl_seconds: Optional[int] = None,
                     protocol: Optional[str] = None,
                     proxy_protocol: Optional[bool] = None,
                     direct: Optional[bool] = None) -> dict[str, Any]:
        res = cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose",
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
    async def unexpose(self, port: int) -> None:
        await self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/{_port_segment(port)}")
        self.exposed = [e for e in self.exposed if e.get("port") != port]
    async def revoke_expose_token(self, token: str, reason: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose/revoke",
                                     json=_compact({"token": token, "reason": reason})))
    async def set_egress_policy(self, mode: str, cidrs: List[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/egress-policy",
                                     json={"mode": mode, "cidrs": cidrs}))
    async def update_network(self, network: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network", json=serialize_network(network or {})))
    async def get_network(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network"))
    async def get_blocked_connections(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/network/blocked"))

    async def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    async def metrics(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/metrics"))

    async def events(self, limit: Optional[int] = None, before: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/events",
                                     query={"limit": limit, "before": before}))

    async def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/usage",
                                     query={"since_ms": since_ms}))

class _AsyncSandboxFiles:
    """vsock file ops — async twin of Sandbox.files."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id
        self._sbx = sbx

    async def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                                     query={"path": path}, raw=True, timeout=timeout))

    async def write(self, path: str, body: _Bytes, timeout: Optional[float] = None,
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
            return await self._write_in_parts(path, body, FILE_WRITE_PART_BYTES, timeout, atomic)
        try:
            await self._put_once(path, body, timeout, atomic)
        except PlatinumError as e:
            # A control plane whose per-write limit is below this body says so: send it in parts of that size.
            limit = _write_limit_from(e)
            data = body.encode("utf-8") if isinstance(body, str) else body
            if limit is None or limit >= len(data):
                raise
            await self._write_in_parts(path, data, limit, timeout, atomic)

    async def _put_once(self, path: str, body: _Bytes, timeout: Optional[float], atomic: bool) -> None:
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files"
        if atomic:
            route += "/atomic"
        try:
            await self._c.request("PUT", route, query={"path": path}, content=body, timeout=timeout)
        except NotFoundError as e:
            # The route itself is missing -> an older control plane. A genuinely
            # missing sandbox is also a 404, but carries ``sandbox_not_found``
            # and keeps its NotFoundError. Neither may read as a success.
            if atomic and e.code != "sandbox_not_found":
                raise _atomic_route_missing(route, e) from e
            raise

    async def _write_in_parts(self, path: str, body: _Bytes, part_bytes: int, timeout: Optional[float],
                              atomic: bool, retried: bool = False) -> None:
        """Async twin of ``Sandbox.files._write_in_parts``: parts up to four at a
        time, one exec joins them, the first failed part stops the rest, and the
        parts are removed after any failure (cancellation included) once nothing
        is still uploading."""
        data = memoryview(body.encode("utf-8") if isinstance(body, str) else body)
        parts, tmp = _file_parts(path, len(data), part_bytes)
        state: Dict[str, Any] = {"next": 0, "stop": False, "error": None}

        async def remove_parts() -> None:
            try:
                await self._sbx.exec(["rm", "-f", "--", *parts, tmp], timeout_ms=60_000)
            except Exception:
                pass

        async def worker() -> None:
            while not state["stop"] and state["next"] < len(parts):
                i = state["next"]
                state["next"] = i + 1
                try:
                    await self._put_once(parts[i], bytes(data[i * part_bytes:(i + 1) * part_bytes]), timeout, False)
                except Exception as e:
                    if not state["stop"]:
                        state["stop"], state["error"] = True, e
                    return

        joined = False
        try:
            await asyncio.gather(*(worker() for _ in range(min(_FILE_WRITE_PARTS_IN_FLIGHT, len(parts)))))
            if state["error"] is not None:
                err = state["error"]
                limit = _write_limit_from(err)
                if limit is not None and limit < part_bytes and not retried:
                    await remove_parts()
                    joined = True  # cleaned up here; the retry owns its own parts
                    return await self._write_in_parts(path, data.tobytes(), limit, timeout, atomic, retried=True)
                raise err
            r = await self._sbx.exec(_join_argv(path, parts, tmp, atomic), timeout_ms=MAX_EXEC_TIMEOUT_MS)
            if r.exit_code != 0:
                raise _join_failed(path, parts, r)
            joined = True
        finally:
            if not joined:
                await remove_parts()

    async def replace_file(self, path: str, body: _Bytes, timeout: Optional[float] = None) -> None:
        """``write(path, body, atomic=True)``, named for what it guarantees.

        Not to be confused with :meth:`replace`, which is an in-place ``sed -E``
        find/replace across many files.
        """
        await self.write(path, body, timeout=timeout, atomic=True)
    async def delete(self, path: str, recurse: bool = False) -> None:
        await self._c.request("DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                              query={"path": path, "recurse": "true" if recurse else None})
    async def list(self, path: str) -> list[dict[str, Any]]:
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/list", query={"path": path})
        if isinstance(r, dict) and r.get("ok") is False:
            raise PlatinumError(0, r, r.get("error") or f"files.list {path} failed")
        return cast("list[dict[str, Any]]", (r or {}).get("entries") or [])
    async def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/stat", query={"path": path}))
    async def exists(self, path: str) -> bool:
        try:
            await self.stat(path)
            return True
        except PlatinumError as e:
            if e.status == 404:
                return False
            raise

    async def mkdir(self, path: str) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/mkdir", query={"path": path})
    async def find(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/find",
                                  query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("matches") or [])

    async def grep(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/grep",
                                  query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("lines") or [])
    async def replace(self, path: str, find: str, replace: str, glob: str = "*") -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/replace",
                                     json={"path": path, "find": find, "replace": replace, "glob": glob}))
    async def watch(self, path: str, interval_ms: Optional[int] = None,
                    max_seconds: int = 300) -> AsyncIterator[dict[str, Any]]:
        """Async generator of file-change events — twin of the sync watch()."""
        params: Dict[str, Any] = {"path": path, "max_seconds": max_seconds}
        if interval_ms is not None:
            params["interval_ms"] = interval_ms
        route = f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files/watch"
        try:
            async with self._c._http.stream("GET", self._c.api_url + route, params=params,
                                            timeout=max_seconds + 30.0) as r:
                if r.status_code >= 400:
                    await r.aread()
                    try:
                        body: Any = r.json()
                    except Exception:
                        body = r.text
                    raise _error_from_response("GET", route, r.status_code, body)
                event, data_lines = "message", []  # type: str, List[str]
                async for line in r.aiter_lines():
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

class _AsyncSandboxSecrets:
    """Org secrets attached to THIS sandbox — async twin of the sync
    ``_SandboxSecrets``. Same contract: keyed on the alias you chose, not a
    binding id, and distinct from ``client.secrets`` (the org's credential
    inventory)."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def list(self) -> dict[str, Any]:
        """GET /:id/secrets — what this box can spend, and whether it is live
        yet. Descriptors only: no value, no placeholder."""
        return _to_sandbox_secrets(await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets"))
    async def set(self, secrets: List[Any]) -> dict[str, Any]:
        """PUT /:id/secrets — make the attached set be EXACTLY this. See
        ``Sandbox.secrets.set`` for the declarative-diff contract."""
        body = {"secrets": [_serialize_secret_attach(e) for e in secrets]}
        return _to_sandbox_secrets(await self._c.request(
            "PUT", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets", json=body))

    async def detach(self, alias: str) -> dict[str, Any]:
        """DELETE /:id/secrets/:alias — drop one, by the key you gave it.
        CHECK ``["warning"]`` ON THE RESULT — see ``Sandbox.secrets.detach``."""
        return _to_sandbox_secrets(await self._c.request(
            "DELETE", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/secrets/{_secret_path(alias)}"))

# ───────────────────────── managed processes ─────────────────────────
#
# Async twin of the sync ``Process`` / ``_SandboxProcesses``. Same routes, same
# bodies, same offset semantics — the only differences are ``await`` and
# ``async for``. Every wire-shape decision (what an offset means, when
# ``exit_code`` is None, when ``exit_signal`` is set, how bytes vs text are
# encoded) lives in the shared helpers imported at the top of this module, so
# the two clients cannot drift.

class AsyncProcess:
    """Handle on one managed process — async twin of :class:`platinum.Process`.
    Obtained from ``sandbox.process.start()``, ``.get()`` or ``.list()``."""
    def __init__(self, client: "AsyncPlatinum", sandbox_id: str, raw: Any, *,
                 cmd: Optional[List[str]] = None):
        self._c = client
        self._sbx = sandbox_id
        self.handle: str = ""
        self.pid: int = 0
        self.cmd: List[str] = cmd or []
        self.pty: bool = False
        self.running: bool = True
        self.exit_code: Optional[int] = None
        #: WHICH signal killed it, None unless one did — named apart from the
        #: ``signal()`` method, which sends one. See ``platinum.Process``.
        self.exit_signal: Optional[int] = None
        self.started_at: Optional[int] = None
        self.exited_at: Optional[int] = None
        self.timed_out: bool = False
        self.stdout_len: int = 0
        self.stderr_len: int = 0
        self.wait_timed_out: Optional[bool] = None
        _apply_proc_record(self, raw)

    def __repr__(self) -> str:
        # Same shape as the sync handle: a signalled process is reported as
        # killed, because `exited(143)` cannot say whether it chose to.
        state = ("running" if self.running
                 else f"killed(signal {self.exit_signal})" if self.exit_signal is not None
                 else f"exited({self.exit_code})")
        return f"<AsyncProcess {self.handle} pid={self.pid} {state}>"

    @property
    def _route(self) -> str:
        return f"/v1/sandboxes/{_resource_id_segment(self._sbx, 'sandbox id')}/processes/{_resource_id_segment(self.handle, 'process handle')}"

    async def refresh(self) -> "AsyncProcess":
        """GET the record and update this handle in place. Works for the whole
        retention window after exit — see ``Process.refresh``."""
        _apply_proc_record(self, await self._c.request("GET", self._route))
        return self

    async def wait(self, timeout_ms: int = 300_000) -> "AsyncProcess":
        """Block until the process exits, then return this handle (updated).
        Server-side wait, spent as consecutive 55s slices below the control
        plane's HTTP edge — see ``Process.wait`` for the full contract.
        Raises ``PlatinumTimeoutError`` on expiry; the process is left running.
        """
        deadline = time.time() + timeout_ms / 1000.0
        while True:
            slice_ms = max(0, min(int((deadline - time.time()) * 1000), 55_000))
            _apply_proc_record(self, await self._c.request(
                "GET", self._route, query={"wait_ms": slice_ms},
                timeout=slice_ms / 1000.0 + 10.0))
            if not self.running:
                return self
            if time.time() >= deadline:
                raise PlatinumTimeoutError(
                    None, f"process {_resource_id_segment(self.handle, 'process handle')} still running after {timeout_ms}ms "
                          f"(it was NOT killed — signal() or kill() to stop it)",
                    "process_wait_timeout")
    async def logs(self, stdout_offset: int = 0, stderr_offset: int = 0,
                   limit: Optional[int] = None, encoding: str = "utf8") -> ProcessLogs:
        """Read output from an absolute byte offset — see ``Process.logs``.
        ``encoding="base64"`` returns ``bytes``; check ``*_dropped`` for holes."""
        return _to_process_logs(await self._c.request(
            "GET", f"{self._route}/logs",
            # base64 on the wire whatever the caller asked for — see
            # _PROC_WIRE_ENCODING for the U+FFFD this avoids.
            query=_compact({"stdout_offset": stdout_offset, "stderr_offset": stderr_offset,
                            "limit": limit, "encoding": _PROC_WIRE_ENCODING})),
            text=encoding != "base64")
    async def stream(self, stdout_offset: int = 0, stderr_offset: int = 0,
                     encoding: str = "utf8", max_seconds: int = 1800,
                     max_reconnects: int = _PROC_STREAM_RECONNECTS) -> AsyncIterator[ProcessEvent]:
        """Follow the output live::

            async for chunk in p.stream():
                if chunk.type in ("stdout", "stderr"):
                    print(chunk.data, end="")

        Identical semantics to the sync ``Process.stream``, decided by the same
        shared ``_ProcStreamer``: the server's 30-minute per-connection cap is a
        ``reconnect`` event and a continuation, NOT the end of the stream; a
        transport error, a stream that ends without a terminal event, or the
        control plane's ``error`` frame all reopen at the last offset seen, so
        no byte is replayed or lost; only those genuine failures spend
        ``max_reconnects``; ``exit`` is the one terminal event; and a 4xx is
        raised immediately rather than retried. Text chunks are decoded here
        from base64 by a decoder carried across reconnects, so a multi-byte
        character split at a chunk boundary survives.
        """
        route = f"{self._route}/stream"
        st = _ProcStreamer(encoding, max_seconds, max_reconnects, stdout_offset, stderr_offset)
        while True:
            st.opened()
            try:
                async with self._c._http.stream("GET", self._c.api_url + route, params=st.params,
                                                timeout=max_seconds + 30.0) as r:
                    if r.status_code >= 400:
                        await r.aread()
                        try:
                            body: Any = r.json()
                        except Exception:
                            body = r.text
                        raise _error_from_response("GET", route, r.status_code, body)
                    frames = _SSEFrames()
                    stop = False
                    async for line in r.aiter_lines():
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
            # Only an empty connection is backed off — see Process.stream.
            if delay:
                await asyncio.sleep(delay)
    async def stdin(self, data: _Bytes, close: bool = False) -> int:
        """Write to stdin; returns bytes written. ``str`` goes as text, ``bytes``
        as base64 (exact) — see ``Process.stdin``. ``close=True`` sends EOF after
        the write."""
        r = await self._c.request("POST", f"{self._route}/stdin",
                                  json=_proc_stdin_body(data, close))
        return int((r or {}).get("written") or 0)
    async def close_stdin(self) -> None:
        """Send EOF without writing anything — ``stdin(b"", close=True)``."""
        await self.stdin(b"", close=True)
    async def signal(self, signal: Union[int, str], group: Optional[bool] = None) -> None:
        """Signal by number (``15``) or name (``"SIGTERM"``). ``group`` unset
        leaves the guest's default (the whole process group) in charge."""
        await self._c.request("POST", f"{self._route}/signal",
                              json=_compact({"signal": signal, "group": group}))
    async def kill(self) -> None:
        """SIGKILL the group; the record (final logs + exit code) is retained.
        Idempotent."""
        await self._c.request("DELETE", self._route)

    async def resize(self, cols: int, rows: int) -> None:
        """Resize the PTY — PTY-mode processes only."""
        await self._c.request("POST", f"{self._route}/resize",
                              json={"cols": cols, "rows": rows})

class _AsyncSandboxProcesses:
    """``sandbox.process`` — async twin of the sync ``_SandboxProcesses``.
        p = await sbx.process.start(["python", "-m", "http.server", "8000"])
        async for chunk in p.stream():
            ...
        await p.signal("SIGTERM")

    An in-VM agent that predates managed processes answers 409
    ``managed_procs_unsupported``; ``exec`` still works on such a box.
    """

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def start(self, cmd: Union[str, List[str]], cwd: Optional[str] = None,
                    env: Optional[Dict[str, str]] = None, pty: Optional[bool] = None,
                    cols: Optional[int] = None, rows: Optional[int] = None,
                    timeout_ms: Optional[int] = None) -> AsyncProcess:
        """Start a process and return immediately with a handle — see
        ``Sandbox.process.start`` for the env-merge, PTY and timeout contracts."""
        r = await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes",
                                  json=_proc_start_body(cmd, cwd, env, pty, cols, rows, timeout_ms))
        return AsyncProcess(self._c, self._id, r, cmd=_normalize_proc_cmd(cmd))

    # typing.List, not the builtin: `list` is shadowed by the method below.
    async def list(self) -> List[AsyncProcess]:
        """Every record the registry holds, including exited ones still inside
        the retention window (default 600s)."""
        r = await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes")
        procs = (r or {}).get("procs") or []
        return [AsyncProcess(self._c, self._id, p) for p in procs]

    async def get(self, handle: str) -> AsyncProcess:
        """One record by handle; ``NotFoundError`` once it has been GC'd."""
        return AsyncProcess(self._c, self._id, await self._c.request(
            "GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/processes/{_resource_id_segment(handle, 'process handle')}"))

class _AsyncWorkers:
    """``client.workers`` — deploy without storage credentials."""
    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c
    async def list(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/workers"))

    async def get(self, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/workers/{_resource_id_segment(name, 'worker name')}"))
    async def deploy_version(self, name: str, *, bundle: bytes, manifest: Dict[str, Any]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/versions",
            files={"bundle": ("index.js", bundle, "application/javascript")}, data={"manifest": _json.dumps(manifest)}))

    async def activate(self, name: str, version: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/activate", json={"version": version}))

    async def storage_credentials(self, name: str, *, ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        """A short-lived S3 credential for this worker's folder, for stock celld tooling."""
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/workers/{_resource_id_segment(name, 'worker name')}/storage-credentials",
            json={"ttl_seconds": ttl_seconds} if ttl_seconds else {}))

    async def deploy(self, name: str, *, wrangler: Dict[str, Any], bundle: bytes) -> dict[str, Any]:
        from . import manifest_from_wrangler
        v = await self.deploy_version(name, bundle=bundle, manifest=manifest_from_wrangler(wrangler))
        return await self.activate(name, str(v["version"]))
