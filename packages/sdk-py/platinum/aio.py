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

import asyncio
import json as _json
import os
import time
from typing import Any, AsyncIterator, Dict, List, Optional, Union, cast

import httpx

from . import (
    ExecResult,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    Template,
    _compact,
    serialize_network,
    _error_from_response,
    _DEFAULT_TIMEOUT,
    # org secrets — one definition of the projections, shared with the sync
    # client, so the two can never disagree about what is (never) returned.
    _check_allow,
    _secret_path,
    _serialize_secret_attach,
    _str,
    _to_binding,
    _to_sandbox_secrets,
    _to_secret,
    _to_secret_page,
)

__all__ = ["AsyncPlatinum", "AsyncSandbox"]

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
        self.regions = _AsyncRegions(self)
        self.health = _AsyncHealth(self)
        self.webhooks = _AsyncWebhooks(self)
        self.volumes = _AsyncVolumes(self)
        self.secrets = _AsyncSecrets(self)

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
                      content: Optional[_Bytes] = None,
                      raw: bool = False,
                      timeout: Optional[float] = None) -> Any:
        """Async twin of Platinum.request — same semantics and error mapping."""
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
        return AsyncSandbox(self._c, r["id"], state=r.get("state"), name=r.get("name"),
                            host_id=r.get("host_id"), warm=r.get("warm"), exposed=r.get("exposed") or [])

    async def get(self, sandbox_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{sandbox_id}"))

    async def connect(self, sandbox_id: str) -> "AsyncSandbox":
        """Fetch an existing sandbox by id and return a hydrated handle."""
        s = await self.get(sandbox_id)
        return AsyncSandbox(self._c, s["id"], state=s.get("state"), name=s.get("name"),
                            host_id=s.get("hostId"))

    async def list(self, *, limit: int = 50, offset: int = 0,
                   state: Optional[str] = None) -> dict[str, Any]:
        """List sandboxes (paginated). Returns ``{rows, total, has_more}``."""
        return cast("dict[str, Any]", await self._c.request("GET", "/v1/sandboxes",
                                     query={"paginated": "true", "limit": limit,
                                            "offset": offset, "state": state}))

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
        await self._c.request("DELETE", f"/v1/sandboxes/{sandbox_id}")

    async def rename(self, sandbox_id: str, name: Optional[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "PATCH", f"/v1/sandboxes/{sandbox_id}", json={"name": name}))


class _AsyncTemplates:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def list(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request("GET", "/v1/templates"))

    async def get(self, template_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/templates/{template_id}"))

    async def delete(self, template_id: str) -> None:
        await self._c.request("DELETE", f"/v1/templates/{template_id}")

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
        return cast("dict[str, Any]", await self._c.request("PATCH", f"/v1/webhooks/{webhook_id}",
                                     json=_compact({"enabled": enabled, "url": url, "events": events})))

    async def delete(self, webhook_id: str) -> None:
        await self._c.request("DELETE", f"/v1/webhooks/{webhook_id}")

    async def test(self, webhook_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/webhooks/{webhook_id}/test", json={}))

    async def deliveries(self, webhook_id: str, status: Optional[str] = None,
                         limit: Optional[int] = None, offset: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/webhooks/{webhook_id}/deliveries",
                                     query={"status": status, "limit": limit, "offset": offset}))

    async def retry_delivery(self, webhook_id: str, delivery_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/retry", json={}))


class _AsyncVolumes:
    def __init__(self, client: "AsyncPlatinum"):
        self._c = client

    async def create(self, size_gb: Optional[int] = None, mount_path: Optional[str] = None,
                     sandbox_id: Optional[str] = None, host_id: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", "/v1/volumes",
                                     json=_compact({"size_gb": size_gb, "mount_path": mount_path,
                                                    "sandbox_id": sandbox_id, "host_id": host_id})))

    async def list(self, include_deleted: bool = False) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request("GET", "/v1/volumes",
                                     query={"include_deleted": "true" if include_deleted else None}))

    async def get(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/volumes/{volume_id}"))

    async def delete(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("DELETE", f"/v1/volumes/{volume_id}"))

    async def attach(self, volume_id: str, sandbox_id: str, mount_path: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/volumes/{volume_id}/attach",
                                     json=_compact({"sandbox_id": sandbox_id, "mount_path": mount_path})))

    async def detach(self, volume_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/volumes/{volume_id}/detach", json={}))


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
                raise PlatinumError(0, last, f"sandbox {self.id} terminal: {st}", "terminal_state")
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
        await self._c.request("POST", f"/v1/sandboxes/{self.id}/pause", json={})

    async def resume(self) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{self.id}/resume", json={})

    async def stop(self, wait_for_stopped: bool = False,
                   wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        wait = wait_for_stopped or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/stop", json={},
            query={"wait_for_state": "stopped", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    async def start(self, wait_for_running: bool = False,
                    wait_timeout_ms: Optional[int] = None) -> dict[str, Any]:
        wait = wait_for_running or wait_timeout_ms is not None
        wait_ms = wait_timeout_ms if wait_timeout_ms is not None else 30_000
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/start", json={},
            query={"wait_for_state": "running", "wait_timeout_ms": wait_ms} if wait else None,
            timeout=(wait_ms / 1000.0 + 30.0) if wait else None))

    async def resize(self, cpu: Optional[int] = None, ram_mb: Optional[int] = None,
                     disk_gb: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/resize",
                                     json=_compact({"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb})))

    async def fork(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/fork", json={}))

    async def clone(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/clone",
                                     json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    async def snapshot(self, name: Optional[str] = None, scrub_env: Optional[List[str]] = None,
                       clear_tmp: Optional[bool] = None, clear_ssh_keys: Optional[bool] = None) -> dict[str, Any]:
        """Async twin of Sandbox.snapshot — see its docstring for semantics."""
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/snapshot",
                                     json=_compact({"name": name, "scrub_env": scrub_env,
                                                    "clear_tmp": clear_tmp,
                                                    "clear_ssh_keys": clear_ssh_keys})))

    async def list_snapshots(self) -> list[dict[str, Any]]:
        return cast("list[dict[str, Any]]", await self._c.request(
            "GET", f"/v1/sandboxes/{self.id}/snapshots"))

    async def delete_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "DELETE", f"/v1/sandboxes/{self.id}/snapshots/{snapshot_id}"))

    async def restore(self, snapshot_id: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/restore",
                                     json={"snapshot_id": snapshot_id} if snapshot_id else {}))

    async def restore_from_backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/restore-from-backup", json={}))

    async def archive(self) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{self.id}/archive", json={})

    async def rename(self, name: Optional[str]) -> dict[str, Any]:
        s = await self._c.sandboxes.rename(self.id, name)
        self.name = s.get("name")
        return s

    async def backup(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/backup", json={}))

    # ── exec / run-code ──
    async def exec(self, cmd: Union[str, List[str]], timeout_ms: int = 30_000) -> ExecResult:
        r = await self._c.request("POST", f"/v1/sandboxes/{self.id}/exec",
                                  json={"cmd": cmd, "timeout_ms": timeout_ms},
                                  timeout=timeout_ms / 1000.0 + 10.0)
        if r.get("error"):
            raise PlatinumError(0, r, r["error"], "exec_failed")
        rr = r.get("result") or {}
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"))

    async def sh(self, script: str, timeout_ms: int = 30_000) -> ExecResult:
        return await self.exec(["sh", "-c", script], timeout_ms=timeout_ms)

    async def run_code(self, code: str, lang: Optional[str] = None,
                       timeout_ms: int = 30_000) -> ExecResult:
        body: Dict[str, Any] = {"code": code, "timeout_ms": timeout_ms}
        if lang is not None:
            body["lang"] = lang
        r = await self._c.request("POST", f"/v1/sandboxes/{self.id}/run-code",
                                  json=body, timeout=timeout_ms / 1000.0 + 10.0)
        return ExecResult(stdout=r.get("stdout", ""), stderr=r.get("stderr", ""),
                          exit_code=r.get("exit_code", 0), error=r.get("error"),
                          duration_ms=r.get("duration_ms"), lang=r.get("lang"))

    # ── networking ──
    async def expose(self, port: int, public: Optional[bool] = None,
                     ttl_seconds: Optional[int] = None) -> dict[str, Any]:
        res = cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/expose",
                                     json=_compact({"port": port, "public": public,
                                                    "ttl_seconds": ttl_seconds})))
        # keep the local cache (and exposed_url()) in sync with this post-create expose
        entry: dict[str, Any] = {"port": port, "url": res.get("url"),
                                 "token": res.get("token"), "public": res.get("token") is None}
        self.exposed = [e for e in self.exposed if e.get("port") != port] + [entry]
        return res

    async def unexpose(self, port: int) -> None:
        await self._c.request("DELETE", f"/v1/sandboxes/{self.id}/expose/{port}")
        self.exposed = [e for e in self.exposed if e.get("port") != port]

    async def revoke_expose_token(self, token: str, reason: Optional[str] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/expose/revoke",
                                     json=_compact({"token": token, "reason": reason})))

    async def set_egress_policy(self, mode: str, cidrs: List[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self.id}/egress-policy",
                                     json={"mode": mode, "cidrs": cidrs}))

    async def update_network(self, network: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/network", json=serialize_network(network or {})))

    async def get_network(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{self.id}/network"))

    async def add_ssh_keys(self, keys: List[str]) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "POST", f"/v1/sandboxes/{self.id}/ssh-keys", json={"keys": keys}))

    # ── observability ──
    async def metrics(self) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{self.id}/metrics"))

    async def usage(self, since_ms: Optional[int] = None) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("GET", f"/v1/sandboxes/{self.id}/usage",
                                     query={"since_ms": since_ms}))


class _AsyncSandboxFiles:
    """vsock file ops — async twin of Sandbox.files."""

    def __init__(self, sbx: "AsyncSandbox"):
        self._c = sbx._c
        self._id = sbx.id

    async def read(self, path: str, timeout: Optional[float] = None) -> bytes:
        return cast("bytes", await self._c.request("GET", f"/v1/sandboxes/{self._id}/files",
                                     query={"path": path}, raw=True, timeout=timeout))

    async def write(self, path: str, body: _Bytes, timeout: Optional[float] = None) -> None:
        await self._c.request("PUT", f"/v1/sandboxes/{self._id}/files",
                              query={"path": path}, content=body, timeout=timeout)

    async def delete(self, path: str, recurse: bool = False) -> None:
        await self._c.request("DELETE", f"/v1/sandboxes/{self._id}/files",
                              query={"path": path, "recurse": "true" if recurse else None})

    async def list(self, path: str) -> list[dict[str, Any]]:
        r = await self._c.request("GET", f"/v1/sandboxes/{self._id}/files/list", query={"path": path})
        if isinstance(r, dict) and r.get("ok") is False:
            raise PlatinumError(0, r, r.get("error") or f"files.list {path} failed")
        return cast("list[dict[str, Any]]", (r or {}).get("entries") or [])

    async def stat(self, path: str) -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request(
            "GET", f"/v1/sandboxes/{self._id}/files/stat", query={"path": path}))

    async def exists(self, path: str) -> bool:
        try:
            await self.stat(path)
            return True
        except PlatinumError as e:
            if e.status == 404:
                return False
            raise

    async def mkdir(self, path: str) -> None:
        await self._c.request("POST", f"/v1/sandboxes/{self._id}/files/mkdir", query={"path": path})

    async def find(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        r = await self._c.request("GET", f"/v1/sandboxes/{self._id}/files/find",
                                  query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("matches") or [])

    async def grep(self, path: str, pattern: str, max: Optional[int] = None) -> List[str]:
        r = await self._c.request("GET", f"/v1/sandboxes/{self._id}/files/grep",
                                  query={"path": path, "pattern": pattern, "max": max})
        return cast("list[str]", r.get("lines") or [])

    async def replace(self, path: str, find: str, replace: str, glob: str = "*") -> dict[str, Any]:
        return cast("dict[str, Any]", await self._c.request("POST", f"/v1/sandboxes/{self._id}/files/replace",
                                     json={"path": path, "find": find, "replace": replace, "glob": glob}))

    async def watch(self, path: str, interval_ms: Optional[int] = None,
                    max_seconds: int = 300) -> AsyncIterator[dict[str, Any]]:
        """Async generator of file-change events — twin of the sync watch()."""
        params: Dict[str, Any] = {"path": path, "max_seconds": max_seconds}
        if interval_ms is not None:
            params["interval_ms"] = interval_ms
        route = f"/v1/sandboxes/{self._id}/files/watch"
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
        return _to_sandbox_secrets(await self._c.request("GET", f"/v1/sandboxes/{self._id}/secrets"))

    async def set(self, secrets: List[Any]) -> dict[str, Any]:
        """PUT /:id/secrets — make the attached set be EXACTLY this. See
        ``Sandbox.secrets.set`` for the declarative-diff contract."""
        body = {"secrets": [_serialize_secret_attach(e) for e in secrets]}
        return _to_sandbox_secrets(await self._c.request(
            "PUT", f"/v1/sandboxes/{self._id}/secrets", json=body))

    async def detach(self, alias: str) -> dict[str, Any]:
        """DELETE /:id/secrets/:alias — drop one, by the key you gave it.
        CHECK ``["warning"]`` ON THE RESULT — see ``Sandbox.secrets.detach``."""
        return _to_sandbox_secrets(await self._c.request(
            "DELETE", f"/v1/sandboxes/{self._id}/secrets/{_secret_path(alias)}"))
