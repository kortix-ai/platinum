"""Apps — a long-running service built from a repository or an image, served
at ``<slug>.apps.<domain>`` and redeployed on each push::

    app = pt.apps.create(slug="api", port=8080,
                         source={"kind": "git", "repo": "https://github.com/acme/api", "ref": "main"},
                         wait_for_live=True)
    pt.apps.update(app["id"], env_mode="merge", runtime_env={       # queues a release
        "LOG_LEVEL": "debug", "API_KEY": {"value": "...", "secret": True}})
    pt.apps.exec(app["id"], ["ls", "-la"])["stdout"]                # in its live VM
    pt.apps.rollback(app["id"])                                     # back to the one before
    pt.apps.domains.add(app["id"], "api.acme.com")

Both the sync and the async (``platinum.aio``) surfaces live here so the wire
shapes are defined once.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Dict, List, Literal, Optional, Union, cast

import httpx

from . import ServerError, ValidationError, _compact, _resource_id_segment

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


#: The ranges ``metrics`` answers for.
MetricsRange = Literal["1h", "24h"]
#: How an update's ``runtime_env`` and ``build_env`` apply, as the API reads ``env_mode``.
EnvMode = Literal["replace", "merge"]
#: Who may open an app's URL: anyone, a visitor with the password, or a request with the token.
AppAccessMode = Literal["public", "password", "token"]


def _read_for(c: Any, seconds: float) -> httpx.Timeout:
    """The client's timeouts, with at least ``seconds`` to read the answer."""
    t: httpx.Timeout = c._http.timeout
    return httpx.Timeout(connect=t.connect, read=None if t.read is None else max(t.read, seconds),
                         write=t.write, pool=t.pool)


def _wait(c: Any, wait_for_live: bool) -> Dict[str, Any]:
    """The query and timeout of a call that may queue a release."""
    if not wait_for_live:
        return {}
    return {"query": {"wait_for_state": "live"}, "timeout": _read_for(c, _WAIT_FOR_LIVE_TIMEOUT_S)}


class AppDeploymentNotLiveError(ServerError):
    """A waited release that ended without going live, or was still under way
    when the API stopped waiting: code ``release_not_live``, whichever call
    queued it. ``deployment`` is the release, None when the answer named none;
    ``body`` is the whole answer."""

    def __init__(self, body: Dict[str, Any]):
        d = body.get("deployment")
        self.deployment: Optional[Dict[str, Any]] = d if isinstance(d, dict) and d.get("id") and d.get("status") else None
        message = "the release the call queued did not go live: the answer names no live release"
        if self.deployment:
            why = self.deployment.get("error") or body.get("error")
            message = (f"release {self.deployment.get('seq')} ({self.deployment['id']}) did not go live: "
                       f"{self.deployment['status']}" + (f": {why}" if why else ""))
        super().__init__(502, body, message, "release_not_live")


def _refused(e: ServerError, wait_for_live: bool) -> ServerError:
    """What a waited call raises for ``e``: a 502 that names a release is that
    release's end; any other (``git_unreachable``) stays what it is."""
    d = e.body.get("deployment") if isinstance(e.body, dict) else None
    return AppDeploymentNotLiveError(e.body) if wait_for_live and e.status == 502 and isinstance(d, dict) and d.get("id") else e


def _ended(answer: Any, wait_for_live: bool) -> Dict[str, Any]:
    """A waited answer, once its release is known to be live: only when the
    answer says so. One that queued no release and names none has nothing to
    wait for and returns as it is."""
    out = cast("Dict[str, Any]", answer)
    if not wait_for_live or not isinstance(out, dict):
        return out
    d = out.get("deployment")
    if out.get("redeploy_queued") is not True and d is None:
        return out
    if isinstance(d, dict) and d.get("status") == "live":
        return out
    raise AppDeploymentNotLiveError(out)


def _env(env: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The variables as the API takes them: a bare string is a plain value."""
    return None if env is None else {k: {"value": v} if isinstance(v, str) else v for k, v in env.items()}


def _argv(cmd: Any, field: str) -> Any:
    if isinstance(cmd, str):
        raise ValidationError(0, {"field": field}, f"{field} is a list of words, not a shell line: "
                              f'["sh", "-c", {cmd!r}] runs one', "bad_request")
    return cmd


def _exec_body(cmd: List[str], cwd: Optional[str], env: Optional[Dict[str, str]], timeout_ms: int) -> Dict[str, Any]:
    return _compact({"cmd": _argv(cmd, "cmd"), "cwd": cwd, "env": env, "timeout_ms": timeout_ms})


def _rollback_body(to_release: Optional[int], to_deployment_id: Optional[str]) -> Dict[str, Any]:
    if to_deployment_id is not None:
        _resource_id_segment(to_deployment_id, "deployment id")
    return _compact({"to_release": to_release, "to_deployment_id": to_deployment_id})


def _put_given(body: Dict[str, Any], **fields: Any) -> Dict[str, Any]:
    for k, v in fields.items():
        if not isinstance(v, _Omitted):
            body[k] = v
    return body


def _create_body(slug: str, port: int, name: Optional[str], source: Optional[Dict[str, Any]],
                 health_path: Optional[str], health_allow_auth: Optional[bool], auto_deploy: Optional[bool],
                 build_env: Optional[Dict[str, Any]], runtime_env: Optional[Dict[str, Any]],
                 cpu: Optional[int], ram_mb: Optional[int], disk_gb: Optional[int], region: Optional[str],
                 sleep_after_minutes: Any, volumes: Optional[AppVolumes], access_mode: Optional[AppAccessMode],
                 access_secret: Optional[str], release_cmd: Any) -> Dict[str, Any]:
    body = _compact({
        "slug": slug, "port": port, "name": name, "source": source, "health_path": health_path,
        "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "build_env": _env(build_env),
        "runtime_env": _env(runtime_env), "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb, "region": region,
        "volumes": dict(volumes) if volumes is not None else None,
        "access_mode": access_mode, "access_secret": access_secret,
    })
    return _put_given(body, sleep_after_minutes=sleep_after_minutes, release_cmd=_argv(release_cmd, "release_cmd"))


def _update_body(name: Any, source: Optional[Dict[str, Any]], port: Optional[int],
                 runtime_env: Optional[Dict[str, Any]], build_env: Optional[Dict[str, Any]],
                 health_path: Optional[str], health_allow_auth: Optional[bool], auto_deploy: Optional[bool],
                 cpu: Any, ram_mb: Any, disk_gb: Any, sleep_after_minutes: Any, volumes: Any,
                 env_mode: Optional[EnvMode], access_mode: Optional[AppAccessMode], access_secret: Optional[str],
                 release_cmd: Any) -> Dict[str, Any]:
    body = _compact({
        "source": source, "port": port, "runtime_env": _env(runtime_env), "build_env": _env(build_env),
        "health_path": health_path, "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy,
        "access_mode": access_mode, "access_secret": access_secret,
    })
    _put_given(body, name=name, cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb, sleep_after_minutes=sleep_after_minutes,
               volumes=dict(volumes) if isinstance(volumes, dict) else volumes,
               release_cmd=_argv(release_cmd, "release_cmd"))
    if not body:
        raise ValueError("update() needs at least one field")
    if env_mode is not None:
        body["env_mode"] = env_mode
    return body


# ───────────────────────── sync ─────────────────────────


class AppDomainsAPI:
    """``client.apps.domains`` — custom hostnames of an app.

    A domain's ``status`` is ``pending`` (add the records in
    ``dns_instructions``, then ``verify``), ``verified``, ``active`` or
    ``suspended`` (its DNS was wrong for days, or another app proved the name).
    ``checked_at`` is its last DNS check, ``failing_since`` and ``reason``
    (``{"code", "message"}``) say since when and why that fails, or are None.
    An apex domain cannot hold a CNAME at most DNS providers:
    ``dns_instructions["apex_note"]`` says what to do instead.
    """

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", self._c._request_strict("GET", _app_path(app_id, "domains")))

    def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        """Add a hostname; it serves the app once ``verify`` finds its DNS records."""
        return cast("Dict[str, Any]", self._c._request_strict("POST", _app_path(app_id, "domains"), json={"hostname": hostname}))

    def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        """Look its DNS up now; safe to repeat. 422 ``txt_missing`` or
        ``dns_not_pointed``: the records are not there yet, and ``details`` in
        the error's ``body`` is what DNS answered. 503 ``dns_timeout``: DNS did
        not answer, try again."""
        return cast("Dict[str, Any]", self._c._request_strict(
            "POST", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"), "verify")))

    def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict(
            "DELETE", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"))))


class AppConnectionsAPI:
    """``client.apps.connections`` — the org's stored git credentials, which
    a git source names as ``connection_id``."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> Dict[str, Any]:
        """``{"connections": [...], "github_app": {...}}``."""
        return cast("Dict[str, Any]", self._c._request_strict("GET", "/v1/apps/connections"))

    def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        """Store a GitHub access token. The answer never carries it back."""
        return cast("Dict[str, Any]", self._c._request_strict(
            "POST", "/v1/apps/connections", json=_compact({"name": name, "token": token})))

    def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("DELETE", _connection_path(connection_id)))

    def repos(self, connection_id: str) -> Dict[str, Any]:
        """``{"repos": [...]}``: the repositories the connection can reach."""
        return cast("Dict[str, Any]", self._c._request_strict("GET", _connection_path(connection_id, "repos")))


class AppsAPI:
    """``client.apps`` — create, deploy, roll back and run apps.

    Every call that can queue a release (``create`` with a source, ``update``
    of anything a release is made from, ``deploy``, ``rollback``) takes
    ``wait_for_live``: the answer then comes once the release ended, and a
    release that did not go live raises ``AppDeploymentNotLiveError``.

    ``release_cmd_may_have_run: True`` means a release ended without going live
    after its ``release_cmd`` was sent to its VM, so the command (a migration,
    say) may have run. It is on that release, wherever one is shown and in the
    ``deployment`` of ``AppDeploymentNotLiveError``, and in the answer of the ``stop``,
    ``delete``, ``cancel_deployment`` or ``rollback`` that ended it.

    409 ``app_stopped`` or ``source_changed`` from ``update``, ``deploy``,
    ``rollback``, ``start`` or ``restart``: the app was stopped, or given
    another source, while the call waited for its turn.

    A redirect is followed only within the API's origin, so a git token or a
    secret variable in a body never reaches another host. A change is sent once,
    never again on its own: a failure does not say whether it was made.
    """

    def __init__(self, c: "Platinum") -> None:
        self._c = c
        self.domains = AppDomainsAPI(c)
        self.connections = AppConnectionsAPI(c)

    def _release(self, method: str, path: str, body: Dict[str, Any], wait_for_live: bool) -> Dict[str, Any]:
        try:
            answer = self._c._request_strict(method, path, json=body, **_wait(self._c, wait_for_live))
        except ServerError as e:
            raise _refused(e, wait_for_live)
        return _ended(answer, wait_for_live)

    def list(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", self._c._request_strict("GET", "/v1/apps"))

    def get(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("GET", _app_path(app_id)))

    def create(self, *, slug: str, port: int, name: Optional[str] = None, source: Optional[Dict[str, Any]] = None,
               health_path: Optional[str] = None, health_allow_auth: Optional[bool] = None,
               auto_deploy: Optional[bool] = None, build_env: Optional[Dict[str, Any]] = None,
               runtime_env: Optional[Dict[str, Any]] = None, cpu: Optional[int] = None,
               ram_mb: Optional[int] = None, disk_gb: Optional[int] = None, region: Optional[str] = None,
               sleep_after_minutes: Optional[int] = OMITTED, volumes: Optional[AppVolumes] = None,
               access_mode: Optional[AppAccessMode] = None, access_secret: Optional[str] = None,
               release_cmd: Optional[List[str]] = OMITTED, wait_for_live: bool = False) -> Dict[str, Any]:
        """Create an app; with a ``source`` its first release is queued.
        ``sleep_after_minutes``: without a request for that long (at most 1440)
        it sleeps, and the next request wakes it; 0 or None keeps it awake.

        ``runtime_env`` / ``build_env``: ``{"KEY": "value"}``, or
        ``{"KEY": {"value": "...", "secret": True}}`` for one never shown again.

        ``volumes``: mount path to a volume, or to ``{"volume", "read_only",
        "subdir"}``. A writable one must be a shared volume (400
        ``volume_not_shared``): during a deploy the old and the new release
        both have it.

        ``access_mode``: who may open the URL, ``"public"`` (the default),
        ``"password"`` or ``"token"``. The last two need ``access_secret``, 8 to
        512 characters, never shown again; a token is printable ASCII with no
        space at either end.

        ``release_cmd``: a command, as a list of 1 to 64 words, run once for
        each release in its new VM before it serves. If it fails the release
        does not go live."""
        body = _create_body(slug, port, name, source, health_path, health_allow_auth, auto_deploy, build_env,
                            runtime_env, cpu, ram_mb, disk_gb, region, sleep_after_minutes, volumes,
                            access_mode, access_secret, release_cmd)
        return self._release("POST", "/v1/apps", body, wait_for_live)

    def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Optional[Dict[str, Any]] = None,
               port: Optional[int] = None, runtime_env: Optional[Dict[str, Any]] = None,
               build_env: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
               health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
               cpu: Optional[int] = OMITTED, ram_mb: Optional[int] = OMITTED, disk_gb: Optional[int] = OMITTED,
               sleep_after_minutes: Optional[int] = OMITTED, volumes: Optional[AppVolumes] = OMITTED,
               env_mode: Optional[EnvMode] = None, access_mode: Optional[AppAccessMode] = None,
               access_secret: Optional[str] = None, release_cmd: Optional[List[str]] = OMITTED,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Edit an app; the arguments mean what they do in ``create``. A change
        to what a release is made from queues one; the running release serves
        until it is live. A field left out is not sent. ``None`` clears
        ``name``, ``cpu``, ``ram_mb``, ``disk_gb``, ``sleep_after_minutes``,
        ``release_cmd`` and ``volumes`` (as ``volumes={}`` does).

        In ``runtime_env`` and ``build_env``, ``None`` removes a variable and
        ``{"keep": True}`` leaves it as it is. ``env_mode`` says what happens to
        those not named: ``"replace"`` (the API's default) removes the plain
        ones and keeps the secret ones, ``"merge"`` keeps all.

        ``access_mode`` and ``access_secret`` apply at once, without a release.
        ``access_mode="public"`` removes the rule and its secret."""
        body = _update_body(name, source, port, runtime_env, build_env, health_path, health_allow_auth,
                            auto_deploy, cpu, ram_mb, disk_gb, sleep_after_minutes, volumes, env_mode,
                            access_mode, access_secret, release_cmd)
        return self._release("PATCH", _app_path(app_id), body, wait_for_live)

    def delete(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("DELETE", _app_path(app_id)))

    def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Queue a release; ``source`` replaces the app's. Starts a stopped app.
        It runs the app's own ``release_cmd``: change that with ``update``."""
        return self._release("POST", _app_path(app_id, "deploy"), _compact({"source": source}), wait_for_live)

    def list_deployments(self) -> List[Dict[str, Any]]:
        """The newest 100 releases of all the organization's apps, each with its ``app``."""
        return cast("List[Dict[str, Any]]", self._c._request_strict("GET", "/v1/apps/deployments"))

    def github_install(self) -> Dict[str, Any]:
        """``{"url": ...}``: where a signed-in person connects GitHub. 400
        ``user_required`` for an API key without a user."""
        return cast("Dict[str, Any]", self._c._request_strict("GET", "/v1/apps/github/install"))

    def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        """The app's newest 200 releases."""
        return cast("List[Dict[str, Any]]", self._c._request_strict("GET", _app_path(app_id, "deployments")))

    def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"))))

    def deployment_logs(self, app_id: str, deployment_id: str, *, cursor: Optional[int] = None) -> Dict[str, Any]:
        """A release's log after ``cursor``. Poll with the ``cursor`` it returns until ``done``."""
        return cast("Dict[str, Any]", self._c._request_strict(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "logs"),
            query={"cursor": cursor}))

    def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict(
            "POST", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "cancel")))

    def rollback(self, app_id: str, *, to_release: Optional[int] = None, to_deployment_id: Optional[str] = None,
                 wait_for_live: bool = False) -> Dict[str, Any]:
        """Go back to an earlier release (the one before the live one when none
        is named). Pushes stop deploying until the next ``deploy``."""
        body = _rollback_body(to_release, to_deployment_id)
        return self._release("POST", _app_path(app_id, "rollback"), body, wait_for_live)

    def stop(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("POST", _app_path(app_id, "stop")))

    def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("POST", _app_path(app_id, "start")))

    def restart(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", self._c._request_strict("POST", _app_path(app_id, "restart")))

    def exec(self, app_id: str, cmd: List[str], *, cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None,
             timeout_ms: int = 30_000) -> Dict[str, Any]:
        """Run a command in the app's live VM and wait for it to end.

        ``cmd`` is the program and its arguments, not a shell line (use
        ``["sh", "-c", "ls | wc -l"]`` for one). ``env`` is ``{"KEY": "value"}``,
        for this command only. It is killed after ``timeout_ms`` (100 to 85000).

        Answers ``exit_code`` (-1 when it has none), ``stdout``, ``stderr``,
        ``duration_ms`` and ``truncated`` (each stream is cut at 1 MiB);
        ``timed_out`` and ``error`` only when it did not run or did not end.

        After 502 ``guest_unreachable`` the
        command may have run; after 413 ``output_too_large`` it did. A sleeping
        app is not woken: 409 ``not_running``, with its ``state`` in the body."""
        return cast("Dict[str, Any]", self._c._request_strict(
            "POST", _app_path(app_id, "exec"), json=_exec_body(cmd, cwd, env, timeout_ms),
            timeout=_read_for(self._c, timeout_ms / 1000.0 + 30.0)))

    def logs(self, app_id: str, *, lines: Optional[int] = None) -> Dict[str, Any]:
        """The last ``lines`` (default 200, at most 2000) of the live release's output."""
        return cast("Dict[str, Any]", self._c._request_strict("GET", _app_path(app_id, "logs"), query={"lines": lines}))

    def metrics(self, app_id: str, *, range: MetricsRange = "1h") -> Dict[str, Any]:
        """CPU and memory of the live release over ``range``: ``"1h"`` or ``"24h"``."""
        return cast("Dict[str, Any]", self._c._request_strict("GET", _app_path(app_id, "metrics"), query={"range": range}))


# ───────────────────────── async ─────────────────────────


class AsyncAppDomainsAPI:
    """``client.apps.domains`` — custom hostnames of an app."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c._request_strict("GET", _app_path(app_id, "domains")))

    async def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "POST", _app_path(app_id, "domains"), json={"hostname": hostname}))

    async def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "POST", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"), "verify")))

    async def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "DELETE", _app_path(app_id, "domains", _resource_id_segment(domain_id, "domain id"))))


class AsyncAppConnectionsAPI:
    """``client.apps.connections`` — the org's stored git credentials."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("GET", "/v1/apps/connections"))

    async def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "POST", "/v1/apps/connections", json=_compact({"name": name, "token": token})))

    async def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("DELETE", _connection_path(connection_id)))

    async def repos(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("GET", _connection_path(connection_id, "repos")))


class AsyncAppsAPI:
    """``client.apps`` — the async mirror of :class:`AppsAPI`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c
        self.domains = AsyncAppDomainsAPI(c)
        self.connections = AsyncAppConnectionsAPI(c)

    async def _release(self, method: str, path: str, body: Dict[str, Any], wait_for_live: bool) -> Dict[str, Any]:
        try:
            answer = await self._c._request_strict(method, path, json=body, **_wait(self._c, wait_for_live))
        except ServerError as e:
            raise _refused(e, wait_for_live)
        return _ended(answer, wait_for_live)

    async def list(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c._request_strict("GET", "/v1/apps"))

    async def get(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("GET", _app_path(app_id)))

    async def create(self, *, slug: str, port: int, name: Optional[str] = None,
                     source: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
                     health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
                     build_env: Optional[Dict[str, Any]] = None, runtime_env: Optional[Dict[str, Any]] = None,
                     cpu: Optional[int] = None, ram_mb: Optional[int] = None, disk_gb: Optional[int] = None,
                     region: Optional[str] = None, sleep_after_minutes: Optional[int] = OMITTED,
                     volumes: Optional[AppVolumes] = None, access_mode: Optional[AppAccessMode] = None,
                     access_secret: Optional[str] = None, release_cmd: Optional[List[str]] = OMITTED,
                     wait_for_live: bool = False) -> Dict[str, Any]:
        body = _create_body(slug, port, name, source, health_path, health_allow_auth, auto_deploy, build_env,
                            runtime_env, cpu, ram_mb, disk_gb, region, sleep_after_minutes, volumes,
                            access_mode, access_secret, release_cmd)
        return await self._release("POST", "/v1/apps", body, wait_for_live)

    async def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Optional[Dict[str, Any]] = None,
                     port: Optional[int] = None, runtime_env: Optional[Dict[str, Any]] = None,
                     build_env: Optional[Dict[str, Any]] = None, health_path: Optional[str] = None,
                     health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
                     cpu: Optional[int] = OMITTED, ram_mb: Optional[int] = OMITTED,
                     disk_gb: Optional[int] = OMITTED, sleep_after_minutes: Optional[int] = OMITTED,
                     volumes: Optional[AppVolumes] = OMITTED, env_mode: Optional[EnvMode] = None,
                     access_mode: Optional[AppAccessMode] = None, access_secret: Optional[str] = None,
                     release_cmd: Optional[List[str]] = OMITTED, wait_for_live: bool = False) -> Dict[str, Any]:
        body = _update_body(name, source, port, runtime_env, build_env, health_path, health_allow_auth,
                            auto_deploy, cpu, ram_mb, disk_gb, sleep_after_minutes, volumes, env_mode,
                            access_mode, access_secret, release_cmd)
        return await self._release("PATCH", _app_path(app_id), body, wait_for_live)

    async def delete(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("DELETE", _app_path(app_id)))

    async def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None,
                     wait_for_live: bool = False) -> Dict[str, Any]:
        return await self._release("POST", _app_path(app_id, "deploy"), _compact({"source": source}), wait_for_live)

    async def list_deployments(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c._request_strict("GET", "/v1/apps/deployments"))

    async def github_install(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("GET", "/v1/apps/github/install"))

    async def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await self._c._request_strict("GET", _app_path(app_id, "deployments")))

    async def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"))))

    async def deployment_logs(self, app_id: str, deployment_id: str, *,
                              cursor: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "GET", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "logs"),
            query={"cursor": cursor}))

    async def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "POST", _app_path(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), "cancel")))

    async def rollback(self, app_id: str, *, to_release: Optional[int] = None,
                       to_deployment_id: Optional[str] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        body = _rollback_body(to_release, to_deployment_id)
        return await self._release("POST", _app_path(app_id, "rollback"), body, wait_for_live)

    async def stop(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("POST", _app_path(app_id, "stop")))

    async def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("POST", _app_path(app_id, "start")))

    async def restart(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict("POST", _app_path(app_id, "restart")))

    async def exec(self, app_id: str, cmd: List[str], *, cwd: Optional[str] = None,
                   env: Optional[Dict[str, str]] = None, timeout_ms: int = 30_000) -> Dict[str, Any]:
        """As :meth:`AppsAPI.exec`: sent once, and a sleeping app is not woken."""
        return cast("Dict[str, Any]", await self._c._request_strict(
            "POST", _app_path(app_id, "exec"), json=_exec_body(cmd, cwd, env, timeout_ms),
            timeout=_read_for(self._c, timeout_ms / 1000.0 + 30.0)))

    async def logs(self, app_id: str, *, lines: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "GET", _app_path(app_id, "logs"), query={"lines": lines}))

    async def metrics(self, app_id: str, *, range: MetricsRange = "1h") -> Dict[str, Any]:
        return cast("Dict[str, Any]", await self._c._request_strict(
            "GET", _app_path(app_id, "metrics"), query={"range": range}))
