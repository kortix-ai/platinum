"""Apps — a long-running service built from a repository or an image, served
at ``<slug>.apps.<domain>`` and redeployed on each push::

    app = pt.apps.create(slug="api", port=8080,
                         source={"kind": "git", "repo": "https://github.com/acme/api", "ref": "main"},
                         wait_for_live=True)
    pt.apps.update(app["id"], runtime_env={"LOG_LEVEL": "debug"})   # queues a release
    pt.apps.rollback(app["id"])                                     # back to the one before
    pt.apps.domains.add(app["id"], "api.acme.com")

Both the sync and the async (``platinum.aio``) surfaces live here so the wire
shapes are defined once.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Dict, List, Optional, Union, cast

from . import _compact, _resource_id_segment

if TYPE_CHECKING:
    from . import Platinum
    from .aio import AsyncPlatinum

#: How long a call with ``wait_for_live=True`` may wait: the API holds the
#: answer until the release ended, up to 20 minutes.
_WAIT_FOR_LIVE_TIMEOUT_S = 20 * 60 + 30.0

#: A volume mount of an app: a mount path to a volume name, or to a spec dict.
AppVolumes = Dict[str, Union[Dict[str, Any], str]]


class _Omitted:
    """An argument left out, where ``None`` means "clear it"."""

    def __repr__(self) -> str:
        return "OMITTED"


#: The default of an argument whose ``None`` is sent as null.
OMITTED: Any = _Omitted()


def _app_path(app_id: str, *rest: str) -> str:
    return "/".join(("/v1/apps", _resource_id_segment(app_id, "app id"), *rest))


def _connection_path(connection_id: str, *rest: str) -> str:
    return "/".join(("/v1/apps/connections", _resource_id_segment(connection_id, "connection id"), *rest))


def _wait(wait_for_live: bool) -> Dict[str, Any]:
    """The query and timeout of a call that may queue a release."""
    if not wait_for_live:
        return {}
    return {"query": {"wait_for_state": "live"}, "timeout": _WAIT_FOR_LIVE_TIMEOUT_S}


def _put_given(body: Dict[str, Any], **fields: Any) -> Dict[str, Any]:
    for k, v in fields.items():
        if not isinstance(v, _Omitted):
            body[k] = v
    return body


def _create_body(slug: str, port: int, name: Optional[str], source: Optional[Dict[str, Any]],
                 health_path: Optional[str], health_allow_auth: Optional[bool], auto_deploy: Optional[bool],
                 build_env: Optional[Dict[str, Any]], runtime_env: Optional[Dict[str, Any]],
                 cpu: Optional[int], ram_mb: Optional[int], disk_gb: Optional[int], region: Optional[str],
                 sleep_after_minutes: Any, volumes: Optional[AppVolumes]) -> Dict[str, Any]:
    body = _compact({
        "slug": slug, "port": port, "name": name, "source": source, "health_path": health_path,
        "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "build_env": build_env,
        "runtime_env": runtime_env, "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb, "region": region,
        "volumes": dict(volumes) if volumes is not None else None,
    })
    return _put_given(body, sleep_after_minutes=sleep_after_minutes)


def _update_body(name: Any, source: Optional[Dict[str, Any]], port: Optional[int],
                 runtime_env: Optional[Dict[str, Any]], build_env: Optional[Dict[str, Any]],
                 health_path: Optional[str], health_allow_auth: Optional[bool], auto_deploy: Optional[bool],
                 cpu: Any, ram_mb: Any, disk_gb: Any, sleep_after_minutes: Any,
                 volumes: Optional[AppVolumes]) -> Dict[str, Any]:
    body = _compact({
        "source": source, "port": port, "runtime_env": runtime_env, "build_env": build_env,
        "health_path": health_path, "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy,
        "volumes": dict(volumes) if volumes is not None else None,
    })
    _put_given(body, name=name, cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb, sleep_after_minutes=sleep_after_minutes)
    if not body:
        raise ValueError("update() needs at least one field")
    return body


# ───────────────────────── sync ─────────────────────────


class AppDomainsAPI:
    """``client.apps.domains`` — custom hostnames of an app."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", self._c.request("GET", _app_path(app_id, "domains")))

    def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        """Add a hostname; it serves the app once ``verify`` finds its DNS record."""
        return cast("Dict[str, Any]", self._c.request("POST", _app_path(app_id, "domains"), json={"hostname": hostname}))

    def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request(
            "POST", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"), "verify")))

    def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request(
            "DELETE", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"))))


class AppConnectionsAPI:
    """``client.apps.connections`` — the org's stored git credentials, which
    a git source names as ``connection_id``."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> Dict[str, Any]:
        """``{"connections": [...], "github_app": {...}}``."""
        return cast("Dict[str, Any]", self._c.request("GET", "/v1/apps/connections"))

    def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        """Store a GitHub access token. The answer never carries it back."""
        return cast("Dict[str, Any]", self._c.request(
            "POST", "/v1/apps/connections", json=_compact({"name": name, "token": token})))

    def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("DELETE", _connection_path(connection_id)))

    def repos(self, connection_id: str) -> Dict[str, Any]:
        """``{"repos": [...]}``: the repositories the connection can reach."""
        return cast("Dict[str, Any]", self._c.request("GET", _connection_path(connection_id, "repos")))


class AppsAPI:
    """``client.apps`` — create, deploy, roll back and run apps.

    Every call that can queue a release (``create`` with a source, ``update``
    of anything a release is made from, ``deploy``, ``rollback``) takes
    ``wait_for_live``: the answer then comes once the release ended, and a
    release that did not go live raises the API's 502 as a ``PlatinumError``.
    """

    def __init__(self, c: "Platinum") -> None:
        self._c = c
        self.domains = AppDomainsAPI(c)
        self.connections = AppConnectionsAPI(c)

    def list(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", self._c.request("GET", "/v1/apps"))

    def get(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("GET", _app_path(app_id)))

    def create(self, *, slug: str, port: int, name: Optional[str] = None, source: Optional[Dict[str, Any]] = None,
               health_path: Optional[str] = None, health_allow_auth: Optional[bool] = None,
               auto_deploy: Optional[bool] = None, build_env: Optional[Dict[str, Any]] = None,
               runtime_env: Optional[Dict[str, Any]] = None, cpu: Optional[int] = None,
               ram_mb: Optional[int] = None, disk_gb: Optional[int] = None, region: Optional[str] = None,
               sleep_after_minutes: Optional[int] = OMITTED, volumes: Optional[AppVolumes] = None,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Create an app; with a ``source`` its first release is queued.
        ``sleep_after_minutes=None`` keeps it awake."""
        body = _create_body(slug, port, name, source, health_path, health_allow_auth, auto_deploy, build_env,
                            runtime_env, cpu, ram_mb, disk_gb, region, sleep_after_minutes, volumes)
        return cast("Dict[str, Any]", self._c.request("POST", "/v1/apps", json=body, **_wait(wait_for_live)))

    def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Optional[Dict[str, Any]] = None,
               port: Optional[int] = None, runtime_env: Optional[Dict[str, Any]] = None,
               build_env: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
               health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
               cpu: Optional[int] = OMITTED, ram_mb: Optional[int] = OMITTED, disk_gb: Optional[int] = OMITTED,
               sleep_after_minutes: Optional[int] = OMITTED, volumes: Optional[AppVolumes] = None,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Edit an app. A change to what a release is made from queues one; the
        running release serves until it is live. ``None`` clears ``name``,
        ``cpu``, ``ram_mb``, ``disk_gb`` and ``sleep_after_minutes``."""
        body = _update_body(name, source, port, runtime_env, build_env, health_path, health_allow_auth,
                            auto_deploy, cpu, ram_mb, disk_gb, sleep_after_minutes, volumes)
        return cast("Dict[str, Any]", self._c.request("PATCH", _app_path(app_id), json=body, **_wait(wait_for_live)))

    def delete(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("DELETE", _app_path(app_id)))

    def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Queue a release; ``source`` replaces the app's. Starts a stopped app."""
        return cast("Dict[str, Any]", self._c.request(
            "POST", _app_path(app_id, "deploy"), json=_compact({"source": source}), **_wait(wait_for_live)))

    def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", self._c.request("GET", _app_path(app_id, "deployments")))

    def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"))))

    def deployment_logs(self, app_id: str, deployment_id: str, *, cursor: Optional[int] = None) -> Dict[str, Any]:
        """A release's log after ``cursor``. Poll with the ``cursor`` it returns until ``done``."""
        return cast("Dict[str, Any]", self._c.request(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "logs"),
            query={"cursor": cursor}))

    def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request(
            "POST", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "cancel")))

    def rollback(self, app_id: str, *, to_release: Optional[int] = None, to_deployment_id: Optional[str] = None,
                 wait_for_live: bool = False) -> Dict[str, Any]:
        """Go back to an earlier release (the one before the live one when none
        is named). Pushes stop deploying until the next ``deploy``."""
        body = _compact({"to_release": to_release, "to_deployment_id": to_deployment_id})
        return cast("Dict[str, Any]", self._c.request(
            "POST", _app_path(app_id, "rollback"), json=body, **_wait(wait_for_live)))

    def stop(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("POST", _app_path(app_id, "stop")))

    def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("POST", _app_path(app_id, "start")))

    def restart(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c.request("POST", _app_path(app_id, "restart")))

    def logs(self, app_id: str, *, lines: Optional[int] = None) -> Dict[str, Any]:
        """The last ``lines`` (default 200, at most 2000) of the live release's output."""
        return cast("Dict[str, Any]", self._c.request("GET", _app_path(app_id, "logs"), query={"lines": lines}))

    def metrics(self, app_id: str, *, range: str = "1h") -> Dict[str, Any]:
        """CPU and memory of the live release over ``range``: ``"1h"`` or ``"24h"``."""
        return cast("Dict[str, Any]", self._c.request("GET", _app_path(app_id, "metrics"), query={"range": range}))


# ───────────────────────── async ─────────────────────────


class AsyncAppDomainsAPI:
    """``client.apps.domains`` — custom hostnames of an app."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c.request("GET", _app_path(app_id, "domains")))

    async def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "POST", _app_path(app_id, "domains"), json={"hostname": hostname}))

    async def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "POST", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"), "verify")))

    async def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "DELETE", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"))))


class AsyncAppConnectionsAPI:
    """``client.apps.connections`` — the org's stored git credentials."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("GET", "/v1/apps/connections"))

    async def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "POST", "/v1/apps/connections", json=_compact({"name": name, "token": token})))

    async def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("DELETE", _connection_path(connection_id)))

    async def repos(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("GET", _connection_path(connection_id, "repos")))


class AsyncAppsAPI:
    """``client.apps`` — the async mirror of :class:`AppsAPI`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c
        self.domains = AsyncAppDomainsAPI(c)
        self.connections = AsyncAppConnectionsAPI(c)

    async def list(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c.request("GET", "/v1/apps"))

    async def get(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("GET", _app_path(app_id)))

    async def create(self, *, slug: str, port: int, name: Optional[str] = None,
                     source: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
                     health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
                     build_env: Optional[Dict[str, Any]] = None, runtime_env: Optional[Dict[str, Any]] = None,
                     cpu: Optional[int] = None, ram_mb: Optional[int] = None, disk_gb: Optional[int] = None,
                     region: Optional[str] = None, sleep_after_minutes: Optional[int] = OMITTED,
                     volumes: Optional[AppVolumes] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        body = _create_body(slug, port, name, source, health_path, health_allow_auth, auto_deploy, build_env,
                            runtime_env, cpu, ram_mb, disk_gb, region, sleep_after_minutes, volumes)
        return cast("Dict[str, Any]", await self._c.request("POST", "/v1/apps", json=body, **_wait(wait_for_live)))

    async def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Optional[Dict[str, Any]] = None,
                     port: Optional[int] = None, runtime_env: Optional[Dict[str, Any]] = None,
                     build_env: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
                     health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
                     cpu: Optional[int] = OMITTED, ram_mb: Optional[int] = OMITTED,
                     disk_gb: Optional[int] = OMITTED, sleep_after_minutes: Optional[int] = OMITTED,
                     volumes: Optional[AppVolumes] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        body = _update_body(name, source, port, runtime_env, build_env, health_path, health_allow_auth,
                            auto_deploy, cpu, ram_mb, disk_gb, sleep_after_minutes, volumes)
        return cast("Dict[str, Any]", await self._c.request(
            "PATCH", _app_path(app_id), json=body, **_wait(wait_for_live)))

    async def delete(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("DELETE", _app_path(app_id)))

    async def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None,
                     wait_for_live: bool = False) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "POST", _app_path(app_id, "deploy"), json=_compact({"source": source}), **_wait(wait_for_live)))

    async def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c.request("GET", _app_path(app_id, "deployments")))

    async def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"))))

    async def deployment_logs(self, app_id: str, deployment_id: str, *,
                              cursor: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "logs"),
            query={"cursor": cursor}))

    async def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "POST", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "cancel")))

    async def rollback(self, app_id: str, *, to_release: Optional[int] = None,
                       to_deployment_id: Optional[str] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        body = _compact({"to_release": to_release, "to_deployment_id": to_deployment_id})
        return cast("Dict[str, Any]", await self._c.request(
            "POST", _app_path(app_id, "rollback"), json=body, **_wait(wait_for_live)))

    async def stop(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("POST", _app_path(app_id, "stop")))

    async def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("POST", _app_path(app_id, "start")))

    async def restart(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request("POST", _app_path(app_id, "restart")))

    async def logs(self, app_id: str, *, lines: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "GET", _app_path(app_id, "logs"), query={"lines": lines}))

    async def metrics(self, app_id: str, *, range: str = "1h") -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c.request(
            "GET", _app_path(app_id, "metrics"), query={"range": range}))
