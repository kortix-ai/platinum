"""Async Platinum client — a full mirror of the sync surface over
``httpx.AsyncClient``. Every method matches the sync client 1:1, just awaited:

    from platinum import AsyncPlatinum          # or: from platinum.aio import AsyncPlatinum

    async with AsyncPlatinum(token="pt_live_...", api_url="https://api.platinum.dev") as dn:
        sbx = await dn.sandboxes.create(template="pt-base", wait_for_running=True)
        r = await sbx.exec(["uname", "-a"])
        print(r.stdout)
        await sbx.delete()

Same contracts as the sync client: no automatic retries, redirects followed,
typed PlatinumError subclasses, PT_TOKEN/PT_API_URL env fallbacks.
"""

from __future__ import annotations

import copy
import asyncio
import json as _json
import os
import time
from typing import Any, AsyncIterator, Dict, List, Literal, Optional, Union, cast

import httpx

from . import (
    AtomicReplaceUnsupportedError,
    ConflictError,
    ExecResult,
    NotFoundError,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    JuicefsManualRecoveryRequiredError,
    ProcessEvent,
    ProcessLogs,
    Template,
    _atomic_route_missing,
    _attach_idempotency_key,
    _compact,
    _created_volume_id,
    serialize_network,
    _error_from_response,
    _DEFAULT_TIMEOUT,
    _SHARE_TIMEOUT,
    _shared_volume_upload_headers,
    _volume_create_size_gib,
    _volume_idempotency_headers,
    _MULTIPART_THRESHOLD,
    _MultipartSource,
    _multipart_part_len,
    _multipart_result,
    _multipart_retryable,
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
    _port_segment,
    _resource_id_segment,
    _secret_path,
    _serialize_secret_attach,
    _str,
    _to_binding,
    _to_sandbox_secrets,
    _to_secret,
    _to_secret_page,
)

from ._volume_batch import (
    BATCH_BYTES as _VOLUME_BATCH_BYTES,
    MULTIPART_THRESHOLD as _VOLUME_MULTIPART_THRESHOLD,
    Item as _VolumeItem,
    ProgressCallback as _ProgressCallback,
    Step as _VolumeStep,
    VolumeFileSource,
    _File as _VolumeFile,
    _driver_of as _volume_driver_of,
    _resolve as _resolve_volume_source,
    batch_steps as _volume_batch_steps,
    build_tar as _build_volume_tar,
    check_local_dir as _check_local_dir,
    check_local_file as _check_local_file,
    default_create_spec as _default_volume_create_spec,
    is_volume_id as _is_volume_id,
    join_volume_path as _join_volume_path,
    needs_limits as _volume_needs_limits,
    normalize_volume_path as _normalize_volume_path,
    plan_items as _plan_volume_items,
    unsupported as _volume_files_unsupported,
)

__all__ = ["AsyncPlatinum", "AsyncSandbox", "AsyncProcess", "AsyncVolume", "AsyncVolumeBatchUpload"]

_Bytes = Union[bytes, bytearray, str]


class AsyncPlatinum:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = _DEFAULT_TIMEOUT,
                 transport: Optional[httpx.AsyncBaseTransport] = None):
        self.token = token or os.environ.get("PT_TOKEN")
        if not self.token:
            raise ValueError("AsyncPlatinum(token=...) or PT_TOKEN env required")
        self.api_url = (api_url or os.environ.get("PT_API_URL") or "http://127.0.0.1:3000").rstrip("/")
        # Same no-retry / follow-redirects contract as the sync client.
        self._http = httpx.AsyncClient(timeout=timeout, follow_redirects=True,
                                       headers={"authorization": f"Bearer {self.token}"},
                                       transport=transport)
        self.sandboxes = _AsyncSandboxes(self)
        self.templates = _AsyncTemplates(self)
        self.workers = _AsyncWorkers(self)
        self.regions = _AsyncRegions(self)
        self.health = _AsyncHealth(self)
        self.webhooks = _AsyncWebhooks(self)
        self.volumes = _AsyncVolumes(self)
        self.secrets = _AsyncSecrets(self)

    def _for_origin(self, origin: Optional[str]) -> "AsyncPlatinum":
        """This client, addressed at another API origin (see ``Platinum._for_origin``).
        Sandbox handles pin themselves to the control plane that owns the sandbox."""
        o = (origin or "").strip().rstrip("/")
        if not o or o == self.api_url:
            return self
        pinned = copy.copy(self)
        pinned.api_url = o
        return pinned

    async def __aenter__(self) -> "AsyncPlatinum":
        return self

    async def __aexit__(self, *a: object) -> None:
        await self._http.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    # ──────────── low-level request (escape hatch) ────────────
    async def request(self, method: str, path: str, *,
                      json: Optional[dict[str, Any]] = None,
                      query: Optional[Dict[str, Any]] = None,
                      content: Optional[Any] = None,
                      files: Optional[Dict[str, Any]] = None,
                      data: Optional[Dict[str, Any]] = None,
                      headers: Optional[Dict[str, str]] = None,
                      raw: bool = False,
                      timeout: Optional[float] = None) -> Any:
        """Async twin of Platinum.request — same semantics and error mapping."""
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
        try:
            try:
                r = await self._http.request(method, self.api_url + path, **kwargs)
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
        except PlatinumError as e:
            _attach_idempotency_key(e, headers)
            raise
        if raw:
            return r.content
        try:
            return r.json()
        except Exception:
            return r.text

    async def me(self) -> dict[str, Any]:
        """Identity + role of the current bearer token."""
        return cast("dict[str, Any]", await self.request("GET", "/v1/me"))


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
                     name: Optional[str] = None,
                     cpu: Optional[int] = None,
                     ram_mb: Optional[int] = None,
                     disk_gb: Optional[int] = None,
                     gpus: Optional[int] = None,
                     env: Optional[dict[str, Any]] = None,
                     env_vars: Optional[dict[str, Any]] = None,
                     volume_ids: Optional[List[str]] = None,
                     volumes: Optional[List[dict[str, Any]]] = None,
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
                     wait_timeout_ms: Optional[int] = None) -> "AsyncSandbox":
        """Async twin of sandboxes.create — same params and wait semantics.

        ``secrets``: org secrets this sandbox may spend, attached before it
        boots (max 16). See ``Platinum.sandboxes.create`` for the full
        contract — the egress a credential needs is derived and applied
        before first boot, nothing lands in the guest, and an unresolvable
        entry fails the create.
        """
        body: Dict[str, Any] = {}
        if template is not None:
            body["template"] = template
        if image is not None:
            body["image"] = image.to_image_spec() if isinstance(image, Template) else image
        for k, v in (
            ("type", type), ("region", region), ("runtime", runtime), ("worker", worker), ("name", name), ("cpu", cpu),
            ("ram_mb", ram_mb), ("disk_gb", disk_gb), ("gpus", gpus),
            ("env", env), ("envVars", env_vars), ("volume_ids", volume_ids), ("volumes", volumes),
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
        if network is not None:
            body["network"] = serialize_network(network)
        if secrets is not None:
            body["secrets"] = [_serialize_secret_attach(e) for e in secrets]

        query = None
        rpc_timeout = None
        if wait_for_running or wait_timeout_ms is not None:
            effective_wait = wait_timeout_ms if wait_timeout_ms is not None else 60_000
            query = {"wait_for_state": "running", "wait_timeout_ms": effective_wait}
            rpc_timeout = effective_wait / 1000.0 + 30.0

        r = await self._c.request("POST", "/v1/sandboxes", json=body, query=query, timeout=rpc_timeout)
        return AsyncSandbox(self._c._for_origin(r.get("api_url")), r["id"], state=r.get("state"), name=r.get("name"),
                            host_id=r.get("host_id"), warm=r.get("warm"), exposed=r.get("exposed") or [])

    async def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(sandbox_id, 'sandbox id')}"))

    async def connect(self, sandbox_id: str) -> "AsyncSandbox":
        """Fetch an existing sandbox by id and return a hydrated handle."""
        s = await self.get(sandbox_id)
        return AsyncSandbox(self._c._for_origin(s.get("api_url")), s["id"], state=s.get("state"), name=s.get("name"),
                            host_id=s.get("hostId"))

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

    async def create(self, name: str, value: str, *, allow: List[str], headers: List[str],
                     description: Optional[str] = None,
                     on_echo: Optional[str] = None) -> dict[str, Any]:
        body: Dict[str, Any] = {"name": name, "value": value,
                                "allow": _check_allow(allow), "headers": headers}
        if description is not None:
            body["description"] = description
        if on_echo is not None:
            body["on_echo"] = on_echo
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


class _AsyncRegions:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request("GET", "/v1/regions"))


class _AsyncHealth:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def check(self) -> dict[str, Any]:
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


class _AsyncVolumes:
    async def from_name(self, name: str, *, create_if_missing: bool = False, timeout: float = 60.0,
                        **create_kwargs: Any) -> "AsyncVolume":
        """An :class:`AsyncVolume` handle for the volume named ``name``."""
        return await AsyncVolume.from_name(name, client=self._c, create_if_missing=create_if_missing,
                                           timeout=timeout, **create_kwargs)

    async def from_id(self, volume_id: str) -> "AsyncVolume":
        """An :class:`AsyncVolume` handle for the volume with this id."""
        return await AsyncVolume.from_id(volume_id, client=self._c)

    def __init__(self, client: "AsyncPlatinum"):
        self._c = client
        self.git = _AsyncGitWorkspaces(client)

    async def create(self, name: Optional[str] = None, *, type: str = "local", driver: Optional[str] = None,
                     size_gb: Optional[int] = None, size_gib: Optional[int] = None, inode_quota: Optional[int] = None,
                     mount_path: Optional[str] = None, sandbox_id: Optional[str] = None,
                     host_id: Optional[str] = None, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """``size_gib`` and ``size_gb`` are the same field: GiB (2**30 bytes)."""
        return cast("dict[str, Any]", await self._c.request("POST", "/v1/volumes",
                                     json=_compact({"name": name, "type": type, "driver": driver,
                                                    "size_gb": _volume_create_size_gib(size_gb, size_gib),
                                                    "inode_quota": inode_quota, "mount_path": mount_path,
                                                    "sandbox_id": sandbox_id, "host_id": host_id}),
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def get_or_create(self, name: str, *, type: str = "local", driver: Optional[str] = None,
                            size_gb: Optional[int] = None, size_gib: Optional[int] = None,
                            inode_quota: Optional[int] = None, mount_path: Optional[str] = None,
                            sandbox_id: Optional[str] = None, host_id: Optional[str] = None,
                            idempotency_key: Optional[str] = None, timeout: float = 60.0) -> dict[str, Any]:
        """Async twin of ``Platinum.volumes.get_or_create``."""
        try:
            return await self.get_by_name(name)
        except NotFoundError:
            pass
        try:
            created = await self.create(name, type=type, driver=driver, size_gb=size_gb, size_gib=size_gib,
                                        inode_quota=inode_quota, mount_path=mount_path, sandbox_id=sandbox_id,
                                        host_id=host_id, idempotency_key=idempotency_key)
        except ConflictError as e:
            if e.code != "duplicate_name":
                raise
            return await self.get_by_name(name)
        operation_id = created.get("operation_id")
        if not isinstance(operation_id, str):
            return created
        operation = await self.wait_operation(operation_id, timeout=timeout)
        return await self.get(_created_volume_id(name, created, operation))

    async def limits(self) -> dict[str, Any]:
        """The effective capacity policy for this organization.

        Mirrors :meth:`platinum.Platinum.volumes.limits`. Read it instead of
        hardcoding a maximum; capacity is in GiB (2**30 bytes) and exceeding
        ``capacity.max_gib`` returns 413 ``volume_capacity_above_max``.
        """
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/volumes/limits"))

    async def list(self, include_deleted: bool = False, include_deleting: bool = False) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", "/v1/volumes",
                                     query={"include_deleted": "true" if include_deleted else None,
                                            "include_deleting": "true" if include_deleting else None}))

    async def get(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}"))

    async def get_by_name(self, name: str) -> dict[str, Any]:
        """Case-insensitive exact lookup without the list endpoint's 200-row cap."""
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/volumes/by-name", query={"name": name}))

    async def rename(self, volume_id: str, name: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("PATCH", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}", json={"name": name}))

    async def resize(self, volume_id: str, size_gib: int, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Resize a Shared Volume cap; shrinking below physical usage is rejected."""
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/resize", json={"size_gb": size_gib},
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def delete(self, volume_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}",
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def attachments(self, volume_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/attachments"))

    async def attach(self, volume_id: str, sandbox_id: str, mount_path: Optional[str] = None,
                     subpath: Optional[str] = None, mode: Optional[str] = None,
                     *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/attach",
                                     json=_compact({"sandbox_id": sandbox_id, "mount_path": mount_path,
                                                    "subpath": subpath, "mode": mode}),
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def detach(self, volume_id: str, sandbox_id: Optional[str] = None,
                     mount_path: Optional[str] = None, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/detach", json=_compact({"sandbox_id": sandbox_id, "mount_path": mount_path}),
            headers=_volume_idempotency_headers(idempotency_key)))

    async def create_snapshot(self, volume_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/snapshots", json={},
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def list_snapshots(self, volume_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/snapshots"))

    async def restore_snapshot(self, volume_id: str, snapshot_id: str, *, name: Optional[str] = None,
                               idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}/restore",
                                     json=_compact({"name": name}), headers=_volume_idempotency_headers(idempotency_key)))

    async def delete_snapshot(self, volume_id: str, snapshot_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/snapshots/{_resource_id_segment(snapshot_id, 'snapshot id')}",
                                     headers=_volume_idempotency_headers(idempotency_key)))

    async def reconcile_usage(self, volume_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/usage/reconcile", json={},
                                     headers=_volume_idempotency_headers(idempotency_key)))

    # ── Durability: what is safe, and how you would know ──────────────────
    #
    # A barrier is a VERIFICATION, not a flush. An acknowledged close()/fsync()
    # is already accepted by the durable store, so there is nothing to drain:
    # the receipt names exactly what it covers and records whether that
    # coverage could be confirmed. It takes no lock and blocks no writer.

    async def sync_status(self, volume_id: str) -> dict[str, Any]:
        """Durability status: per-attachment write state and the last receipt.

        ``state`` is ``verified`` if and ONLY if a SETTLED barrier receipt of
        the volume's CURRENT generation proves it. A healthy attachment is not
        proof, and a receipt taken before a restore replaced the contents is
        reported as superseded (``last_settled_barrier.current`` false) rather
        than as proof. ``unverifiable`` means this volume has no remote durable
        store to verify against.

        Every write state uses the same three words: ``buffered``
        (``not-observable`` — nothing in the API can see a sandbox's page
        cache), ``durable``, and ``replicated`` (``unavailable``: one region,
        one bucket, one copy, reported as a state rather than as 0 or by
        omission).
        """
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/sync"))

    async def barrier(self, volume_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Take a durability barrier and return its receipt.

        A receipt is something you keep and quote later, so a lost response
        has to recover the SAME receipt instead of taking a second one covering
        a different instant: resend the same key. Pass ``idempotency_key`` to
        choose it yourself (store it first if a retry must survive a restart).
        Without one the SDK mints a key; the receipt returns it as
        ``idempotency_key``, and if the call fails it is on the error as
        ``err.idempotency_key``.

        A ``pending`` receipt is not a failure — poll it with
        :meth:`get_barrier`. An ``uncertain`` one means the check could not be
        completed; it is neither success nor failure, and taking another
        barrier will not turn it into either.
        """
        headers = _volume_idempotency_headers(idempotency_key)
        receipt = cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/barriers",
                               json={}, headers=headers))
        return {**receipt, "idempotency_key": headers["idempotency-key"]}

    async def get_barrier(self, volume_id: str, barrier_id: str, *, wait_ms: int = 0) -> dict[str, Any]:
        """Read one barrier receipt; the server-side wait is capped at 5 s."""
        if isinstance(wait_ms, bool) or not isinstance(wait_ms, int) or wait_ms < 0 or wait_ms > 5_000:
            raise ValueError("wait_ms must be an integer from 0 through 5000")
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/barriers/{_resource_id_segment(barrier_id, 'barrier id')}",
            query={"wait_ms": wait_ms}))

    async def get_operation(self, operation_id: str, *, wait_ms: int = 0,
                            timeout: Optional[float] = None) -> dict[str, Any]:
        if isinstance(wait_ms, bool) or not isinstance(wait_ms, int) or wait_ms < 0 or wait_ms > 5_000:
            raise ValueError("wait_ms must be an integer from 0 through 5000")
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/volume-operations/{_resource_id_segment(operation_id, 'operation id')}",
            query={"wait_ms": wait_ms}, timeout=timeout))

    async def wait_operation(self, operation_id: str, *, timeout: float = 60.0) -> dict[str, Any]:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0 or timeout > 3600:
            raise ValueError("timeout must be a number from 0 through 3600 seconds")
        deadline = time.monotonic() + float(timeout)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise PlatinumTimeoutError(None, f"GET /v1/volume-operations/{_resource_id_segment(operation_id, 'operation id')} did not reach a terminal state within {timeout}s")
            operation = await self.get_operation(
                operation_id, wait_ms=min(5_000, max(0, int(remaining * 1000))),
                timeout=max(0.001, remaining),
            )
            if operation.get("state") == "uncertain" and operation.get("manual_required") is True:
                raise JuicefsManualRecoveryRequiredError(operation)
            if operation.get("state") in {"succeeded", "failed", "cancelled"}:
                return operation
            delay = min(max(float(operation.get("poll_after_ms") or 500) / 1000.0, 0.025), deadline - time.monotonic())
            if delay > 0:
                await asyncio.sleep(delay)

    async def upload(self, volume_id: str, path: str, content: Any, *,
                     content_type: Optional[str] = None, content_length: Optional[int] = None,
                     timeout: float = _SHARE_TIMEOUT, multipart: str = "auto") -> dict[str, Any]:
        """Upload bytes or an async stream without SDK buffering.

        Byte payloads infer their length. Async iterators must pass
        ``content_length`` because HTTP chunking cannot satisfy the server's
        pre-admission quota check. ``multipart`` as in the sync client.
        """
        if multipart != "never" and _MultipartSource.accepts(content):
            size = memoryview(content).nbytes if isinstance(content, (bytes, bytearray, memoryview)) else os.fstat(content.fileno()).st_size
            if multipart == "always" or size > _MULTIPART_THRESHOLD:
                try:
                    return await self.upload_multipart(volume_id, path, content)
                except PlatinumError as e:
                    if e.code != "multipart_upload_unavailable" or multipart == "always":
                        raise
        return cast("dict[str, Any]", await self._c.request("PUT", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files",
                                     query={"path": path}, content=content,
                                     headers=_shared_volume_upload_headers(content, content_type, content_length),
                                     timeout=timeout))

    # ── resumable multipart uploads (JuiceFS volumes) ──
    def _uploads_path(self, volume_id: str, upload_id: Optional[str] = None) -> str:
        base = f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/uploads"
        return base if upload_id is None else f"{base}/{_resource_id_segment(upload_id, 'upload id')}"

    async def create_upload(self, volume_id: str, path: str, size_bytes: int, *,
                            part_size: Optional[int] = None, sha256: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", self._uploads_path(volume_id), json=_compact({
            "path": path, "size_bytes": size_bytes, "part_size": part_size, "sha256": sha256})))

    async def upload_part(self, volume_id: str, upload_id: str, part_number: int, data: bytes, *,
                          sha256: Optional[str] = None, timeout: float = 600.0) -> dict[str, Any]:
        headers = {"content-type": "application/octet-stream", "content-length": str(len(data))}
        if sha256:
            headers["x-pt-part-sha256"] = sha256
        return cast("dict[str, Any]", await self._c.request("PUT", f"{self._uploads_path(volume_id, upload_id)}/parts/{int(part_number)}",
                                                            content=data, headers=headers, timeout=timeout))

    async def get_upload(self, volume_id: str, upload_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", self._uploads_path(volume_id, upload_id)))

    async def list_uploads(self, volume_id: str, *, path: Optional[str] = None, state: Optional[str] = None) -> List[Dict[str, Any]]:
        out = await self._c.request("GET", self._uploads_path(volume_id), query={"path": path, "state": state})
        return cast("List[Dict[str, Any]]", out.get("uploads", []))

    async def complete_upload(self, volume_id: str, upload_id: str, *, sha256: Optional[str] = None, timeout: float = 1800.0) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"{self._uploads_path(volume_id, upload_id)}/complete",
                                                            json=_compact({"sha256": sha256}), timeout=timeout))

    async def abort_upload(self, volume_id: str, upload_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", self._uploads_path(volume_id, upload_id)))

    async def upload_multipart(self, volume_id: str, path: str, source: Any, *,
                               part_size: Optional[int] = None, concurrency: int = 4,
                               on_progress: Optional[Any] = None, resume: Union[str, Dict[str, str]] = "auto",
                               checksum: bool = True, sha256: Optional[str] = None, retries: int = 3,
                               part_timeout: float = 600.0) -> dict[str, Any]:
        """Async twin of ``Platinum.volumes.upload_multipart``: parts are read
        and hashed off the event loop, at most ``concurrency`` in flight."""
        import hashlib

        src = _MultipartSource(source)
        try:
            async def with_retry(fn: Any) -> Any:
                for attempt in range(retries + 1):
                    try:
                        return await fn()
                    except PlatinumError as e:
                        if attempt >= retries or not _multipart_retryable(e):
                            raise
                        await asyncio.sleep(min(2 ** (attempt + 1), 15))

            session: Optional[Dict[str, Any]] = None
            resumed = False
            if isinstance(resume, dict):
                session = await with_retry(lambda: self.get_upload(volume_id, resume["upload_id"]))
                if session["path"] != path or int(session["size_bytes"]) != src.size:
                    raise PlatinumError(0, None, f"upload {session['upload_id']} is for {session['path']} ({session['size_bytes']} bytes), not this file", "upload_resume_mismatch")
                resumed = True
            elif resume == "auto":
                for u in await with_retry(lambda: self.list_uploads(volume_id, path=path, state="active")):
                    if int(u["size_bytes"]) == src.size and (part_size is None or int(u["part_size"]) == part_size):
                        session = await with_retry(lambda: self.get_upload(volume_id, u["upload_id"]))
                        resumed = True
                        break
            if session is None:
                session = await self.create_upload(volume_id, path, src.size, part_size=part_size, sha256=sha256)
            s = session
            try:
                if s["state"] == "completed":
                    return _multipart_result({"upload_id": s["upload_id"], "path": s["path"], "size_bytes": s["size_bytes"],
                                              "part_count": s["part_count"], "quota_enforcement": "filesystem"}, resumed, int(s["part_count"]))
                have = set(s.get("received_parts") or [])
                todo = [n for n in range(int(s["part_count"])) if n not in have]
                state = {"bytes": sum(_multipart_part_len(s, n) for n in have), "parts": len(have)}
                gate = asyncio.Semaphore(max(1, min(concurrency, 64)))

                def report() -> None:
                    if on_progress:
                        on_progress({"upload_id": s["upload_id"], "uploaded_bytes": state["bytes"], "total_bytes": src.size,
                                     "parts_done": state["parts"], "part_count": s["part_count"]})

                def read_part(n: int) -> tuple[bytes, Optional[str]]:
                    data = src.read(n * int(s["part_size"]), _multipart_part_len(s, n))
                    return data, (hashlib.sha256(data).hexdigest() if checksum else None)

                async def send(n: int) -> None:
                    async with gate:
                        data, digest = await asyncio.to_thread(read_part, n)
                        await with_retry(lambda: self.upload_part(volume_id, s["upload_id"], n, data, sha256=digest, timeout=part_timeout))
                        state["bytes"] += len(data)
                        state["parts"] += 1
                        report()

                report()
                tasks = [asyncio.ensure_future(send(n)) for n in todo]
                try:
                    await asyncio.gather(*tasks)
                except BaseException:
                    for t in tasks:
                        t.cancel()
                    raise
                done = await with_retry(lambda: self.complete_upload(volume_id, s["upload_id"], sha256=sha256))
                return _multipart_result(done, resumed, int(s["part_count"]) - len(todo))
            except PlatinumError as e:
                if e.upload_id is None:
                    e.upload_id = s["upload_id"]
                raise
        finally:
            src.close()

    async def download(self, volume_id: str, path: str, *, timeout: float = _SHARE_TIMEOUT) -> bytes:
        return cast(bytes, await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/download",
                                                 query={"path": path}, raw=True, timeout=timeout))

    async def download_stream(self, volume_id: str, path: str, *, chunk_size: int = 64 * 1024,
                              timeout: float = _SHARE_TIMEOUT) -> AsyncIterator[bytes]:
        """Yield a Shared Volume file without buffering it in the SDK."""
        try:
            async with self._c._http.stream("GET", self._c.api_url + f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/download",
                                             params={"path": path}, timeout=timeout) as response:
                if response.status_code >= 400:
                    try: body: Any = response.json()
                    except Exception: body = response.text
                    raise _error_from_response("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/download", response.status_code, body)
                async for chunk in response.aiter_bytes(chunk_size=chunk_size):
                    yield chunk
        except PlatinumError:
            raise
        except httpx.TimeoutException as e:
            raise PlatinumTimeoutError(None, "Shared Volume download timed out client-side") from e
        except httpx.HTTPError as e:
            raise PlatinumConnectionError(None, f"Shared Volume download failed: {e}") from e

    async def upload_archive(self, volume_id: str, path: str, content: Any, *,
                             content_length: Optional[int] = None,
                             timeout: float = _SHARE_TIMEOUT) -> dict[str, Any]:
        """JuiceFS volumes: extract a tar archive below ``path`` ("" = volume root)."""
        return cast("dict[str, Any]", await self._c.request("PUT", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/archive",
                                     query={"path": path}, content=content,
                                     headers=_shared_volume_upload_headers(content, "application/x-tar", content_length),
                                     timeout=timeout))

    async def download_archive_stream(self, volume_id: str, path: str = "", *, chunk_size: int = 64 * 1024,
                                      timeout: float = _SHARE_TIMEOUT) -> AsyncIterator[bytes]:
        """JuiceFS volumes: yield a directory as a tar stream without buffering it."""
        url_path = f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/archive"
        try:
            async with self._c._http.stream("GET", self._c.api_url + url_path, params={"path": path}, timeout=timeout) as response:
                if response.status_code >= 400:
                    try: body: Any = response.json()
                    except Exception: body = response.text
                    raise _error_from_response("GET", url_path, response.status_code, body)
                async for chunk in response.aiter_bytes(chunk_size=chunk_size):
                    yield chunk
        except PlatinumError:
            raise
        except httpx.TimeoutException as e:
            raise PlatinumTimeoutError(None, "Shared Volume archive download timed out client-side") from e
        except httpx.HTTPError as e:
            raise PlatinumConnectionError(None, f"Shared Volume archive download failed: {e}") from e

    async def stat(self, volume_id: str, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/stat", query={"path": path}))

    async def list_files(self, volume_id: str, *, path: Optional[str] = None,
                         cursor: Optional[str] = None, limit: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files",
                                     query={"path": path, "cursor": cursor, "limit": limit}))

    async def mkdir(self, volume_id: str, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/mkdir", json={"path": path}))

    async def delete_file(self, volume_id: str, path: str, *, recursive: bool = False) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files",
                                     json={"path": path, "recursive": recursive}))

    async def copy(self, volume_id: str, source_path: str, destination_path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/copy",
                                     json={"source_path": source_path, "destination_path": destination_path}))

    async def move(self, volume_id: str, source_path: str, destination_path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/move",
                                     json={"source_path": source_path, "destination_path": destination_path}))

    async def presign(self, volume_id: str, path: str, operation: Literal["download"] = "download", *, expires_in: Optional[int] = None,
                      content_type: Optional[str] = None) -> dict[str, Any]:
        if operation != "download":
            raise ValueError("Shared Volume upload presigns are disabled; use upload()")
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/files/presign",
                               json=_compact({"path": path, "operation": operation, "expires_in": expires_in,
                                                    "content_type": content_type})))


class _AsyncGitWorkspaces:
    """Async mirror of ``volumes.git``. It exposes no filesystem coordinate,
    remote, credential, or gitdir; those remain host-only implementation data.
    Project usage reconciliation is an explicit observe-only durable operation
    over the hidden canonical bare repository."""

    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list_projects(self) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", "/v1/git-projects"))

    async def project_workspaces(self, project_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/workspaces"))

    async def project_merges(self, project_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/merges"))

    async def reconcile_project_usage(self, project_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/usage/reconcile", json={},
            headers=_volume_idempotency_headers(idempotency_key)))

    async def delete_project(self, project_id: str, *, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """Purges a project only after the host proves bare-repo quota release."""
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}", json={},
            headers=_volume_idempotency_headers(idempotency_key)))

    async def create_workspace(self, volume_id: str, project_id: str, sandbox_id: str, *,
                               branch: Optional[str] = None, base_commit: Optional[str] = None,
                               mount_path: Optional[str] = None,
                               idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/volumes/{_resource_id_segment(volume_id, 'volume id')}/git/workspaces",
            json=_compact({"project_id": project_id, "sandbox_id": sandbox_id,
                           "branch": branch, "base_commit": base_commit, "mount_path": mount_path}),
            headers=_volume_idempotency_headers(idempotency_key)))

    async def get_workspace(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}"))

    async def status(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/status"))

    async def diff(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/diff"))

    async def log(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/log"))

    async def branches(self, workspace_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/branches"))

    async def list_checkpoints(self, workspace_id: str) -> List[dict[str, Any]]:
        return cast("List[dict[str, Any]]", await self._c.request("GET", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/checkpoints"))

    async def checkpoint(self, workspace_id: str, *, expected_head: Optional[str] = None,
                         message: Optional[str] = None, idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/checkpoints",
            json=_compact({"expected_head": expected_head, "message": message}),
            headers=_volume_idempotency_headers(idempotency_key)))

    async def restore(self, workspace_id: str, checkpoint_id: str, *, expected_head: Optional[str] = None,
                      idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}/restore",
            json=_compact({"checkpoint_id": checkpoint_id, "expected_head": expected_head}),
            headers=_volume_idempotency_headers(idempotency_key)))

    async def delete_workspace(self, workspace_id: str, *, retention_days: Optional[int] = None,
                               idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/git-workspaces/{_resource_id_segment(workspace_id, 'git workspace id')}",
            json=_compact({"retention_days": retention_days}),
            headers=_volume_idempotency_headers(idempotency_key)))

    async def merge(self, project_id: str, source_branch: str, target_branch: str, *,
                    expected_target: Optional[str] = None, message: Optional[str] = None,
                    idempotency_key: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/git-projects/{_resource_id_segment(project_id, 'git project id')}/merge",
            json=_compact({"source_branch": source_branch, "target_branch": target_branch,
                           "expected_target": expected_target, "message": message}),
            headers=_volume_idempotency_headers(idempotency_key)))


# ───────────────────────── sandbox handle ─────────────────────────


class AsyncSandbox:
    def __init__(self, client: AsyncPlatinum, sandbox_id: str, *,
                 state: Optional[str] = None, name: Optional[str] = None,
                 host_id: Optional[str] = None, warm: Optional[bool] = None,
                 exposed: Optional[list[dict[str, Any]]] = None):
        self._c = client
        self.id = sandbox_id
        self.warm = bool(warm)
        self.name = name
        self.host_id = host_id
        self.exposed: list[dict[str, Any]] = exposed or []
        self.files = _AsyncSandboxFiles(self)
        self.secrets = _AsyncSandboxSecrets(self)
        # Managed processes — async twin of Sandbox.process.
        self.process = _AsyncSandboxProcesses(self)
        # share (virtio-fs) disabled 2026-07-15 — see sync _SandboxShare in __init__.py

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
        deadline = time.time() + timeout
        while True:
            last = await self.refresh()
            st = last.get("state")
            if st == target:
                return last
            if (st or "").startswith("failed") or st in ("lost", "deleted"):
                raise PlatinumError(0, last, f"sandbox {_resource_id_segment(self.id, 'sandbox id')} terminal: {st}", "terminal_state")
            if time.time() + interval >= deadline:
                break
            await asyncio.sleep(interval)
        raise PlatinumTimeoutError(last, f"timeout waiting for {target} ({last.get('state')})")

    async def delete(self) -> None:
        await self._c.sandboxes.delete(self.id)

    async def kill(self) -> None:
        """Alias of delete()."""
        await self.delete()

    async def pause(self) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/pause", json={})

    async def resume(self) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resume", json={})

    async def stop(self, wait_for_stopped: bool = False,
                   wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/stop", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    async def start(self, wait_for_running: bool = False,
                    wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    async def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
                     disk_gb: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/resize",
                                     json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    async def fork(self, volume_policy: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/fork", json=_compact({"volume_policy": volume_policy})))

    async def clone(self, snapshot_id: Optional[str] = None, volume_policy: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/clone",
                                     json=_compact({"snapshot_id": snapshot_id, "volume_policy": volume_policy})))

    async def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                       clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Async twin of Sandbox.snapshot — see its docstring for semantics."""
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/snapshot",
                                     json=_compact({"name": name, "scrub_env": scrub_env,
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

    async def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/backup", json={}))

    # ── exec / run-code ──
    async def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000) -> ExecResult:
        # Sent as asked; the API clamps an over-budget deadline and reports it
        # on the response (see MAX_EXEC_TIMEOUT_MS).
        r = await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/exec",
                                  json={"cmd": cmd, "timeout_ms": timeout_ms},
                                  timeout=timeout_ms / 1000.0 + 10.0)
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))

    async def sh(self, script: str, timeout_ms: int = 30_000) -> ExecResult:
        return await self.exec(["sh", "-c", script], timeout_ms=timeout_ms)

    async def run_code(self, code: str, lang: Optional[str] = None,
                       timeout_ms: int = 30_000) -> ExecResult:
        body: Dict[str, Any] = {"code": code, "timeout_ms": timeout_ms}
        if lang is not None:
            body["lang"] = lang
        r = await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/run-code",
                                  json=body, timeout=timeout_ms / 1000.0 + 10.0)
        return ExecResult(stdout=r.get("stdout", ""), stderr=r.get("stderr", ""),
                          exit_code=r.get("exit_code", 0), error=r.get("error"),
                          duration_ms=r.get("duration_ms"), lang=r.get("lang"),
                          timeout_ms=r.get("timeout_ms"),
                          timeout_ms_clamped=r.get("timeout_ms_clamped"))

    # ── networking ──
    async def expose(self, port: int, public: Optional[bool] = None,
                     ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        res = cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/expose",
                                     json=_compact({"port": port, "public": public,
                                                    "ttl_seconds": ttl_seconds})))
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

    async def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    async def metrics(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/metrics"))

    async def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self.id, 'sandbox id')}/usage",
                                     query={"since_ms": since_ms}))


class _AsyncSandboxFiles:
    """vsock file ops — async twin of Sandbox.files."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", await self._c.request("GET", f"/v1/sandboxes/{_resource_id_segment(self._id, 'sandbox id')}/files",
                                     query={"path": path}, raw=True, timeout=timeout))

    async def write(self, path: str, body: _Bytes, timeout: Optional[float] = None,
                    *, atomic: bool = False) -> None:
        """PUT /:id/files — write ``body`` to ``path``.

        ``atomic=True`` goes to a DIFFERENT endpoint
        (``PUT /:id/files/atomic``), where the guest streams the bytes into a
        sibling temp file, fsyncs it and renames it over the destination, so a
        concurrent reader — another sandbox on the same shared volume, possibly
        on another host — sees the whole old file or the whole new one and never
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

    async def deploy(self, name: str, *, wrangler: Dict[str, Any], bundle: bytes) -> dict[str, Any]:
        from . import manifest_from_wrangler
        v = await self.deploy_version(name, bundle=bundle, manifest=manifest_from_wrangler(wrangler))
        return await self.activate(name, str(v["version"]))


# ── volume handles ────────────────────────────────────────────────────────


async def _aiter_chunks(f: Any, size: int) -> AsyncIterator[bytes]:
    left = size
    while left > 0:
        chunk = await asyncio.to_thread(f.read, min(1024 * 1024, left))
        if not chunk:
            raise PlatinumError(0, None, "a file changed size while it was being uploaded", "upload_source_changed")
        left -= len(chunk)
        yield chunk


class AsyncVolumeBatchUpload:
    """Async twin of :class:`platinum.VolumeBatchUpload`::

        async with vol.batch_upload() as batch:
            batch.put_file("./model.bin", "/models/model.bin")
            batch.put_directory("./data", "/data")

    The block's end sends the batch; an exception in the block discards it.
    Local files are walked and archived in a worker thread.
    """

    def __init__(self, volume: "AsyncVolume", *, on_progress: Optional[_ProgressCallback] = None,
                 batch_bytes: int = _VOLUME_BATCH_BYTES) -> None:
        self.volume = volume
        self._items: List[_VolumeItem] = []
        self._state = "open"
        self._on_progress = on_progress
        self._batch_bytes = batch_bytes
        self._result: Optional[Dict[str, Any]] = None
        self._error: Optional[BaseException] = None

    @property
    def result(self) -> Optional[Dict[str, Any]]:
        return self._result

    def _open(self) -> None:
        if self._state != "open":
            raise PlatinumError(0, None, f"this batch upload was already {'discarded' if self._state == 'discarded' else 'sent'}",
                                "batch_closed")

    def put_file(self, src: VolumeFileSource, remote_path: str) -> "AsyncVolumeBatchUpload":
        self._open()
        remote = _normalize_volume_path(remote_path)
        _check_local_file(src)
        self._items.append(("file", remote, src))
        return self

    def put_directory(self, local_dir: Union[str, "os.PathLike[str]"], remote_dir: str = "/") -> "AsyncVolumeBatchUpload":
        self._open()
        remote = _normalize_volume_path(remote_dir, allow_root=True)
        self._items.append(("dir", remote, _check_local_dir(local_dir)))
        return self

    def discard(self) -> None:
        if self._state == "open":
            self._state = "discarded"
            self._items.clear()

    async def flush(self) -> Dict[str, Any]:
        if self._error is not None:
            raise self._error
        if self._result is not None:
            return self._result
        if self._state == "discarded":
            raise PlatinumError(0, None, "this batch upload was discarded", "batch_discarded")
        self._state = "sent"
        try:
            self._result = await self._run()
        except BaseException as e:
            self._error = e
            raise
        return self._result

    async def _run(self) -> Dict[str, Any]:
        vol = self.volume
        if vol.driver == "local":
            raise _volume_files_unsupported(vol.label)
        plan = await asyncio.to_thread(_plan_volume_items, self._items)
        try:
            steps = _volume_batch_steps(plan, driver=vol.driver, label=vol.label, batch_bytes=self._batch_bytes,
                                        on_progress=self._on_progress)
            reply: Any = None
            error: Optional[BaseException] = None
            while True:
                try:
                    step = steps.throw(error) if error is not None else steps.send(reply)
                except StopIteration as done:
                    return dict(done.value)
                reply, error = None, None
                try:
                    reply = await vol._run_step(step)
                except Exception as e:
                    error = e
        finally:
            plan.close()

    async def __aenter__(self) -> "AsyncVolumeBatchUpload":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc_type is not None:
            self.discard()
            return
        if self._state == "open":
            await self.flush()


class AsyncVolume:
    """Async twin of :class:`platinum.Volume`: a volume addressed by name or
    id with file operations on plain volume paths."""

    def __init__(self, client: "AsyncPlatinum", row: Dict[str, Any]) -> None:
        self.client = client
        self._row = row
        self.id: str = str(row["id"])
        self.name: str = str(row.get("name") or "")
        self.driver: str = _volume_driver_of(row)

    def __repr__(self) -> str:
        return f"AsyncVolume(id={self.id!r}, name={self.name!r}, driver={self.driver!r})"

    @property
    def label(self) -> str:
        return self.name or self.id

    @classmethod
    async def from_name(cls, name: str, *, client: Optional["AsyncPlatinum"] = None, create_if_missing: bool = False,
                        timeout: float = 60.0, **create_kwargs: Any) -> "AsyncVolume":
        c = client if client is not None else AsyncPlatinum()
        if not create_if_missing:
            return cls(c, await c.volumes.get_by_name(name))
        try:
            return cls(c, await c.volumes.get_by_name(name))
        except NotFoundError:
            pass
        limits = await c.volumes.limits() if _volume_needs_limits(create_kwargs) else {}
        spec = _default_volume_create_spec(limits, create_kwargs)
        return cls(c, await c.volumes.get_or_create(name, timeout=timeout, **spec))

    @classmethod
    async def from_id(cls, volume_id: str, *, client: Optional["AsyncPlatinum"] = None) -> "AsyncVolume":
        c = client if client is not None else AsyncPlatinum()
        return cls(c, await c.volumes.get(volume_id))

    @classmethod
    async def lookup(cls, name_or_id: str, *, client: Optional["AsyncPlatinum"] = None) -> "AsyncVolume":
        c = client if client is not None else AsyncPlatinum()
        if _is_volume_id(name_or_id):
            try:
                return cls(c, await c.volumes.get(name_or_id))
            except NotFoundError:
                pass
        return cls(c, await c.volumes.get_by_name(name_or_id))

    async def info(self) -> Dict[str, Any]:
        self._row = await self.client.volumes.get(self.id)
        return self._row

    def _files(self) -> None:
        if self.driver == "local":
            raise _volume_files_unsupported(self.label)

    async def _run_step(self, step: _VolumeStep) -> Any:
        v = self.client.volumes
        if step[0] == "archive":
            tar, size = await asyncio.to_thread(_build_volume_tar, step[1])
            try:
                return await v.upload_archive(self.id, "", _aiter_chunks(tar, size), content_length=size)
            finally:
                tar.close()
        if step[0] == "mkdir":
            return await v.mkdir(self.id, step[1])
        return await self._upload(step[1], multipart=bool(step[2]))

    async def _upload(self, f: _VolumeFile, *, multipart: bool) -> Dict[str, Any]:
        v = self.client.volumes
        if multipart:
            source: Any = f.data if f.data is not None else (f.path if f.path is not None else f.fileobj)
            try:
                return await v.upload_multipart(self.id, f.remote, source)
            except PlatinumError as e:
                if e.code != "multipart_upload_unavailable":
                    raise
        if f.data is not None:
            return await v.upload(self.id, f.remote, f.data, multipart="never")
        r = f.reader()
        try:
            return await v.upload(self.id, f.remote, _aiter_chunks(r, f.size), content_length=f.size, multipart="never")
        finally:
            r.close()

    async def put_file(self, src: VolumeFileSource, remote_path: str) -> Dict[str, Any]:
        self._files()
        remote = _normalize_volume_path(remote_path)
        _check_local_file(src)
        f = await asyncio.to_thread(_resolve_volume_source, remote, src)
        try:
            return await self._upload(f, multipart=self.driver != "object_fuse" and f.size > _VOLUME_MULTIPART_THRESHOLD)
        finally:
            f.close()

    def batch_upload(self, *, on_progress: Optional[_ProgressCallback] = None,
                     batch_bytes: int = _VOLUME_BATCH_BYTES) -> AsyncVolumeBatchUpload:
        return AsyncVolumeBatchUpload(self, on_progress=on_progress, batch_bytes=batch_bytes)

    async def read_file(self, path: str, *, chunk_size: int = 1024 * 1024) -> AsyncIterator[bytes]:
        """The file's bytes, streamed."""
        self._files()
        async for chunk in self.client.volumes.download_stream(self.id, _normalize_volume_path(path), chunk_size=chunk_size):
            yield chunk

    async def listdir(self, path: str = "/", *, recursive: bool = False) -> List[Dict[str, Any]]:
        self._files()
        out: List[Dict[str, Any]] = []
        queue = [_normalize_volume_path(path, allow_root=True)]
        while queue:
            d = queue.pop(0)
            cursor: Optional[str] = None
            while True:
                page = await self.client.volumes.list_files(self.id, path=d, cursor=cursor, limit=1000)
                for e in page.get("entries", []):
                    out.append(e)
                    if recursive and e.get("type") == "directory":
                        queue.append(str(e["path"]))
                cursor = page.get("next_cursor")
                if not cursor:
                    break
        return out

    async def stat(self, path: str) -> Dict[str, Any]:
        self._files()
        return await self.client.volumes.stat(self.id, _normalize_volume_path(path))

    async def mkdir(self, path: str) -> Dict[str, Any]:
        self._files()
        return await self.client.volumes.mkdir(self.id, _normalize_volume_path(path))

    async def remove_file(self, path: str, *, recursive: bool = False) -> Dict[str, Any]:
        self._files()
        return await self.client.volumes.delete_file(self.id, _normalize_volume_path(path), recursive=recursive)

    async def copy_files(self, src_paths: Union[str, List[str]], dst_path: str) -> List[Dict[str, Any]]:
        self._files()
        dst = _normalize_volume_path(dst_path, allow_root=True)
        out: List[Dict[str, Any]] = []
        for src in [src_paths] if isinstance(src_paths, str) else src_paths:
            p = _normalize_volume_path(src)
            out.append(await self.client.volumes.copy(self.id, p, _join_volume_path(dst, p.rsplit("/", 1)[-1])))
        return out
