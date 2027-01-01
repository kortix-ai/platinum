"""Apps: a long-running service built from an image, a git repository or an uploaded build context, or a static site,
behind a stable URL::

    app = pt.apps.create(slug="api", port=8080, wait_for_live=True,
                         source={"kind": "git", "repo": "https://github.com/acme/api", "ref": "main"})
    pt.apps.update(app["id"], env_mode="merge", runtime_env={       # queues a release
        "LOG_LEVEL": "debug", "API_KEY": {"value": "...", "secret": True}})
    pt.apps.exec(app["id"], ["ls", "-la"])["stdout"]                # in its live VM
    pt.apps.rollback(app["id"])                                     # back to the one before

Answers are the API's JSON objects as they are. Both the sync and the async (``platinum.aio``) surfaces live here, so
the wire shapes are defined once.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Dict, List, Literal, Optional, Sequence, Union, cast

import httpx

from . import ServerError, ValidationError, _compact, _resource_id_segment

if TYPE_CHECKING:
    from . import Platinum
    from .aio import AsyncPlatinum

#: Longest a waited release takes: the API waits up to 20 minutes, plus the request's own time.
_WAIT_FOR_LIVE_S = 21 * 60.0
#: What the API gives a command that names no ``timeout_ms``, and the room its answer gets beyond the command's own time.
_EXEC_DEFAULT_MS, _EXEC_ANSWER_S = 30_000, 30.0
_LOG_TARGETS = "/v1/apps/log-targets"

#: One environment value: a bare string is a plain value; ``{"value": "...", "secret": True}`` is never shown again. An
#: update also takes ``{"keep": True}`` (leave a stored one as it is) and ``None`` (remove it).
AppEnv = Dict[str, Union[str, Dict[str, Any], None]]
#: Path in the app to a volume (its name or id), or to ``{"volume", "read_only", "subdir"}``.
AppVolumes = Dict[str, Union[str, Dict[str, Any]]]
#: Who may open the app's URL: anyone, or whoever sends the app's password or token (``access_secret``).
AppAccessMode = Literal["public", "password", "token"]
#: How far back ``metrics`` looks. An installation that keeps no telemetry has only ``1h`` and ``24h``.
AppMetricsRange = Literal["1h", "6h", "24h", "7d", "30d"]
AppLogLevel = Literal["info", "warn", "error"]
#: What an app's owner can be alerted about.
AppAlertKind = Literal["app_down", "deploy_failed", "cpu", "disk"]
#: How log lines are sent to a place of yours: OpenTelemetry over HTTP (protobuf), or one JSON object a line.
AppLogFormat = Literal["otlp", "jsonl"]


class _Omitted:
    def __repr__(self) -> str:
        return "OMITTED"


#: The default of an ``update`` argument: it is left out, where ``None`` is sent.
OMITTED: Any = _Omitted()


class AppDeploymentNotLiveError(ServerError):
    """A waited release (``wait_for_live=True``) that ended without going live, or was still under way when the API
    stopped waiting. ``.code`` is ``release_not_live`` whichever call queued it, ``.body`` the whole answer and
    ``.deployment`` the release (None when the answer named none)."""

    def __init__(self, body: Any):
        d = _release_in(body)
        why = f": {d['error']}" if d and d.get("error") else ""
        super().__init__(502, body, f"release {d['seq']} ({d['id']}) did not go live: {d['status']}{why}" if d else
                         "the release the call queued did not go live: the answer names no live release", "release_not_live")
        self.deployment: Optional[Dict[str, Any]] = d


def _release_in(body: Any) -> Optional[Dict[str, Any]]:
    """The release an answer names, when it has its id, number and status."""
    d = body.get("deployment") if isinstance(body, dict) else None
    return d if isinstance(d, dict) and d.get("id") and isinstance(d.get("seq"), int) and d.get("status") else None


def _refused(field: str, message: str) -> ValidationError:
    return ValidationError(0, {"field": field}, message, "bad_request")


def _app(app_id: str, *rest: str) -> str:
    return "/".join(("/v1/apps", _resource_id_segment(app_id, "app id"), *rest))


def _deployment(app_id: str, deployment_id: str, *rest: str) -> str:
    return _app(app_id, "deployments", _resource_id_segment(deployment_id, "deployment id"), *rest)


def _domain(app_id: str, domain_id: str, *rest: str) -> str:
    return _app(app_id, "domains", _resource_id_segment(domain_id, "domain id"), *rest)


def _hostname(hostname: Any) -> Dict[str, Any]:
    if not isinstance(hostname, str) or not hostname.strip():
        raise _refused("hostname", "domains.add needs a hostname")
    return {"hostname": hostname.strip()}


def _connection(connection_id: str, *rest: str) -> str:
    return "/".join(("/v1/apps/connections", _resource_id_segment(connection_id, "connection id"), *rest))


def _token(token: Any, name: Optional[str]) -> Dict[str, Any]:
    if not isinstance(token, str) or not token:
        raise _refused("token", "connections.create needs a token")
    return _compact({"token": token, "name": name})


def _preview(app_id: str, number: Any) -> str:
    path = _app(app_id, "previews")
    if not isinstance(number, int) or isinstance(number, bool) or number < 1:
        raise _refused("number", "previews.deploy needs the number of a pull request")
    return f"{path}/{number}/deploy"


def _alert(app_id: str, kind: str) -> str:
    return _app(app_id, "alerts", _resource_id_segment(kind, "alert kind"))


def _alert_body(fields: Dict[str, Any]) -> Dict[str, Any]:
    body = _compact(fields)
    if not body:
        raise _refused("options", "alerts.set needs at least one of on, threshold, for_minutes, email and webhook")
    return body


def _log_target(target_id: str, *rest: str) -> str:
    return "/".join((_LOG_TARGETS, _resource_id_segment(target_id, "log target id"), *rest))


def _log_target_body(fields: Dict[str, Any]) -> Dict[str, Any]:
    """What is refused is not repeated: it can be a token."""
    body = _compact(fields)
    headers = body.get("headers")
    if headers is not None and (not isinstance(headers, dict) or not all(isinstance(x, str) for kv in headers.items() for x in kv)):
        raise _refused("headers", "headers must be a dict of name: string")
    return body


def _log_target_change(url: Optional[str], headers: Optional[Dict[str, str]], resume: bool) -> Dict[str, Any]:
    body = _log_target_body({"url": url, "headers": headers, "resume": True if resume else None})
    if not body:
        raise _refused("options", "log_targets.update needs at least one of url, headers and resume=True")
    return body


def _send(c: Any, method: str, path: str, body: Optional[Dict[str, Any]] = None, *,
          query: Optional[Dict[str, Any]] = None, read_s: Optional[float] = None) -> Any:
    """One Apps request, of the sync client or (awaited) of the async one.

    A change is sent once, never again on its own: a 503 or a dropped connection does not say whether it was made, and a
    second deploy, rollback or create is not the same as one. A redirect is refused: one to another host would carry the
    body (a git token, secret values) there. ``read_s`` is how long the answer may take; the client's own is kept when longer."""
    timeout: Optional[httpx.Timeout] = None
    if read_s is not None:
        t: httpx.Timeout = c._http.timeout
        timeout = httpx.Timeout(connect=t.connect, write=t.write, pool=t.pool, read=None if t.read is None else max(t.read, read_s))
    return c._call(c._retries, method, path, json=body, query=query, timeout=timeout, single=method != "GET", redirects=False)


def _wait(wait_for_live: bool) -> Dict[str, Any]:
    return {"query": {"wait_for_state": "live"}, "read_s": _WAIT_FOR_LIVE_S} if wait_for_live else {}


def _waited_error(e: ServerError, wait_for_live: bool) -> ServerError:
    """Create, deploy and rollback answer a release that did not go live with a 502 carrying it. Any other 502
    (``git_unreachable``) stays what it is."""
    d = e.body.get("deployment") if isinstance(e.body, dict) else None
    return AppDeploymentNotLiveError(e.body) if wait_for_live and e.status == 502 and isinstance(d, dict) and d.get("id") else e


def _live(answer: Any, wait_for_live: bool) -> Dict[str, Any]:
    """A waited answer, refused unless its release went live. Only one that names no release and queued none (an edit
    that changed nothing, a create without a source) passes without."""
    out = cast("Dict[str, Any]", answer)
    if wait_for_live and isinstance(out, dict) and (out.get("deployment") is not None or out.get("redeploy_queued") is True):
        d = _release_in(out)
        if d is None or d["status"] != "live":
            raise AppDeploymentNotLiveError(out)
    return out


def _body(fields: Dict[str, Any]) -> Dict[str, Any]:
    """The create or update body: what was left out dropped, bare environment strings made ``{"value"}``, and what the API
    would take for something else refused."""
    body = {k: v for k, v in fields.items() if v is not OMITTED}
    for k in ("runtime_env", "build_env"):
        if body.get(k) is not None:
            body[k] = _env(body[k], k)
    if body.get("volumes") is not None and not isinstance(body["volumes"], dict):
        raise _refused("volumes", "volumes must be a dict of path: volume, or None")
    if body.get("ports") is not None and not isinstance(body["ports"], dict):
        raise _refused("ports", "ports must be a dict of name: port, or None")
    for k in ("release_cmd", "start_cmd"):
        if body.get(k) is not None:
            body[k] = _argv(body[k], k)
    return body


def _env(env: Any, field: str) -> Dict[str, Any]:
    if not isinstance(env, dict):
        raise _refused(field, f"{field} must be a dict of KEY: value")
    for k, v in env.items():
        if not (v is None or isinstance(v, str) or (isinstance(v, dict) and (isinstance(v.get("value"), str) or v.get("keep") is True))):
            raise _refused(f"{field}.{k}", f'{field}.{k} must be a string, {{"value", "secret"}}, {{"keep": True}} or None')
    return {k: {"value": v} if isinstance(v, str) else v for k, v in env.items()}


def _argv(cmd: Any, field: str) -> List[str]:
    if not isinstance(cmd, (list, tuple)) or not cmd or not all(isinstance(w, str) for w in cmd):
        raise _refused(field, f'{field} must be the program and its arguments as a list of strings; for a shell line, ["sh", "-c", line]')
    return list(cmd)


def _update_body(fields: Dict[str, Any], env_mode: Any) -> Dict[str, Any]:
    body = _body(fields)
    if not body:
        raise _refused("options", "apps.update needs at least one field to change")
    if env_mode is not None:
        if env_mode not in ("replace", "merge"):
            raise _refused("env_mode", 'env_mode must be "replace" or "merge"')
        body["env_mode"] = env_mode
    return body


def _at(app_id: str, vm: Optional[str], leaf: str) -> str:
    """The app, or the one of its VMs that is named: an address of its own, so an API that cannot choose one answers 404
    and never for another."""
    return _app(app_id, leaf) if vm is None else _app(app_id, "vms", _resource_id_segment(vm, "VM id"), leaf)


def _asked(what: str, **filters: Any) -> Dict[str, Any]:
    """What a read of saved telemetry asks for, as a query. The query drops an empty value, and a filter dropped on the way
    finds everything: so one is refused, but for an empty text to look for."""
    query = {k: ",".join(v) if isinstance(v, (list, tuple)) else v for k, v in filters.items() if v is not None}
    for k, v in query.items():
        if v == "" and k != "q":
            raise _refused(k, f"apps.{what}: {k} is empty; leave it out to ask without it")
    return query


def _exec(cmd: Any, cwd: Optional[str], env: Any, timeout_ms: Optional[int]) -> Dict[str, Any]:
    """The body of an exec, and how long its answer may take."""
    if env is not None and (not isinstance(env, dict) or not all(isinstance(v, str) for v in env.values())):
        raise _refused("env", "env must be a dict of KEY: string")
    return {"body": _compact({"cmd": _argv(cmd, "cmd"), "cwd": cwd, "env": env, "timeout_ms": timeout_ms}),
            "read_s": (_EXEC_DEFAULT_MS if timeout_ms is None else timeout_ms) / 1000.0 + _EXEC_ANSWER_S}


def _rollback_body(to_release: Optional[int], to_deployment_id: Optional[str]) -> Dict[str, Any]:
    if to_deployment_id is not None:
        _resource_id_segment(to_deployment_id, "deployment id")
    return _compact({"to_release": to_release, "to_deployment_id": to_deployment_id})


class _AppDomains:
    """``client.apps.domains``: hostnames of your own that serve the app.

    A domain's ``status`` is ``pending`` (add its DNS records, then ``verify``), ``verified``, ``active`` or ``suspended`` (its
    DNS was wrong for days, or another app proved the name). ``dns_instructions`` holds the records: ``txt`` proves the name is
    yours, ``cname`` sends its traffic to the app, and ``apex_note`` says what an apex domain uses instead."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", _send(self._c, "GET", _app(app_id, "domains")))

    def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        """Add a hostname. It serves the app once its records are there and ``verify`` has found them."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _app(app_id, "domains"), _hostname(hostname)))

    def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        """Check the hostname's DNS now. Records that are not there yet are a 422 ``txt_missing`` or ``dns_not_pointed``, with
        what was found in the error's body."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _domain(app_id, domain_id, "verify"), {}))

    def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", _send(self._c, "DELETE", _domain(app_id, domain_id)))


class _AppConnections:
    """``client.apps.connections``: saved git credentials, which a git source names by ``connection_id``."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> Dict[str, Any]:
        """The organization's ``connections``, and whether a GitHub App can be installed (``github_app``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", "/v1/apps/connections"))

    def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        """Save a GitHub access token, checked with GitHub first. It is never shown again."""
        return cast("Dict[str, Any]", _send(self._c, "POST", "/v1/apps/connections", _token(token, name)))

    def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", _send(self._c, "DELETE", _connection(connection_id)))

    def repos(self, connection_id: str, *, q: Optional[str] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """The ``repos`` the connection can reach, a page at a time: pass ``next_cursor`` back as ``cursor`` until it is None.
        ``q`` keeps the names that hold it."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _connection(connection_id, "repos"), query={"q": q, "cursor": cursor}))


class _AppPreviews:
    """``client.apps.previews``: the previews an app has of its pull requests."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self, app_id: str) -> Dict[str, Any]:
        """Whether the app has previews (``enabled``), for which ``pull_requests`` (at most 200; ``total`` counts them all),
        and what one is given, costs and is held to. A preview is an app of its own: :meth:`_Apps.get`, ``logs`` and
        ``delete`` take its ``id``."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "previews")))

    def deploy(self, app_id: str, number: int) -> Dict[str, Any]:
        """Deploy the newest commit of an open pull request, also when its preview was deleted. It gets in line: the answer
        says what it waits for (``waits``), and :meth:`list` when it is deployed. One that can have no preview is a 409
        ``no_preview``, with the ``reason`` in the error's body."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _preview(app_id, number), {}))


class _AppAlerts:
    """``client.apps.alerts``: what the app's owner is alerted about, and what set an alert off."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self, app_id: str) -> Dict[str, Any]:
        """The app's ``alerts`` and how each stands (``state``: ``ok``, ``firing``, ``no_data`` or ``off``), the latest 50
        times one went off (``events``) and which ``channels`` are set up. A preview has no alerts, and a static site only
        ``deploy_failed``."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "alerts")))

    def set(self, app_id: str, kind: AppAlertKind, *, on: Optional[bool] = None, threshold: Optional[float] = None,
            for_minutes: Optional[int] = None, email: Optional[bool] = None, webhook: Optional[bool] = None) -> Dict[str, Any]:
        """Change one alert and get it back as it is now; what is left out stays. ``threshold`` (percent, 1 to 100) is for
        ``cpu`` and ``disk``. ``for_minutes`` (1, 2, 5, 10, 15 or 30) is how long it must last, not for ``deploy_failed``.
        ``email`` tells the organization's owners and admins, ``webhook`` its webhooks."""
        return cast("Dict[str, Any]", _send(self._c, "PUT", _alert(app_id, kind), _alert_body(
            {"on": on, "threshold": threshold, "for_minutes": for_minutes, "email": email, "webhook": webhook})))

    def reset(self, app_id: str, kind: AppAlertKind) -> Dict[str, Any]:
        """Put one alert back to its default, and get it back as it is now."""
        return cast("Dict[str, Any]", _send(self._c, "DELETE", _alert(app_id, kind)))


class _AppLogTargets:
    """``client.apps.log_targets``: places outside the platform that the log lines of the organization's apps are sent to. Only
    its owners and admins change them. The address and the headers can hold a token, so an answer has only the ``host`` and the
    ``header_names``."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c

    def list(self) -> Dict[str, Any]:
        """The ``log_targets``, each with how it does (``status``: ``ok``, ``failing``, ``off`` or ``no_data``), what waits for it
        and what was lost, and the ``limit`` of how many there can be."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _LOG_TARGETS))

    def create(self, *, format: AppLogFormat, url: str, headers: Optional[Dict[str, str]] = None, app_id: Optional[str] = None) -> Dict[str, Any]:
        """Send lines to ``url`` from now on: https, on port 443, and outside the platform. ``headers`` (at most 5) go with every
        request. ``app_id`` sends the lines of that app only; without it, those of every app, also of apps to come. An address
        that nothing can be sent to is a 400 ``bad_url``."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _LOG_TARGETS, _log_target_body(
            {"format": format, "url": url, "headers": headers, "app_id": app_id})))

    def update(self, target_id: str, *, url: Optional[str] = None, headers: Optional[Dict[str, str]] = None, resume: bool = False) -> Dict[str, Any]:
        """Change where it sends to; lines that wait go there too. ``headers`` take the place of all it has, and ``{}`` is none. A
        new ``url`` needs them again (400 ``headers_required``). ``resume=True`` tries again now, also a target that was switched
        off because it failed for days; any other change does that too."""
        return cast("Dict[str, Any]", _send(self._c, "PATCH", _log_target(target_id), _log_target_change(url, headers, resume)))

    def delete(self, target_id: str) -> Dict[str, Any]:
        """Stop sending. Lines that still wait for it are not sent."""
        return cast("Dict[str, Any]", _send(self._c, "DELETE", _log_target(target_id)))

    def test(self, target_id: str) -> Dict[str, Any]:
        """Send it one line now. A target that does not take it is an answer with ``ok`` False, its ``http_status``, or the
        ``error`` that says why there was none."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _log_target(target_id, "test"), {}))


class _Apps:
    """``client.apps``. Each create, edit, deploy or rollback queues a release: the API builds it, boots it, checks its
    health path and switches the URL to it. With ``wait_for_live=True`` the call answers once that release has ended, and
    raises :class:`AppDeploymentNotLiveError` when it did not go live.

    ``release_cmd_may_have_run`` in an answer says that a release ended without going live after its release command was
    sent: the command (a migration, say) may have run."""

    def __init__(self, c: "Platinum") -> None:
        self._c = c
        self.domains = _AppDomains(c)
        self.connections = _AppConnections(c)
        self.previews = _AppPreviews(c)
        self.alerts = _AppAlerts(c)
        self.log_targets = _AppLogTargets(c)

    def _release(self, method: str, path: str, body: Dict[str, Any], wait_for_live: bool) -> Dict[str, Any]:
        try:
            answer = _send(self._c, method, path, body, **_wait(wait_for_live))
        except ServerError as e:
            raise _waited_error(e, wait_for_live)
        return _live(answer, wait_for_live)

    def list(self) -> List[Dict[str, Any]]:
        """The organization's apps, newest first."""
        return cast("List[Dict[str, Any]]", _send(self._c, "GET", "/v1/apps"))

    def get(self, app_id: str) -> Dict[str, Any]:
        """The app, its latest releases (``deployments``) and, for a git app, its push webhook (``git_webhook``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id)))

    def create(self, *, slug: str, port: Optional[int] = None, source: Optional[Dict[str, Any]] = None,
               name: Optional[str] = None, health_path: Optional[str] = None, health_allow_auth: Optional[bool] = None,
               auto_deploy: Optional[bool] = None, build_env: Optional[AppEnv] = None, runtime_env: Optional[AppEnv] = None,
               cpu: Optional[int] = None, ram_mb: Optional[int] = None, disk_gb: Optional[int] = None,
               region: Optional[str] = None, replicas: Optional[int] = None, sleep_after_minutes: Optional[int] = None,
               access_mode: Optional[AppAccessMode] = None, access_secret: Optional[str] = None,
               volumes: Optional[AppVolumes] = None, release_cmd: Optional[List[str]] = None,
               start_cmd: Optional[List[str]] = None, ports: Optional[Dict[str, int]] = None,
               wait_for_live: bool = False) -> Dict[str, Any]:
        """Create an app; with a ``source`` its first release is queued (``deployment``).

        - ``slug``: one DNS label, the first part of the app's URL.
        - ``port``: the port the app serves HTTP on. A static site needs none.
        - ``source``, one of:
          ``{"kind": "image", "image", "username", "token"}``: pinned, by a tag other than ``latest`` or by digest; the last
          two are the login of a registry that asks for one (``token`` is never shown again);
          ``{"kind": "git", "repo", "ref", "subdir", "dockerfile", "token", "connection_id"}``: a private repository needs
          ``token`` (never shown again) or ``connection_id``;
          ``{"kind": "source", "context_s3_key", "dockerfile"}``: a build context uploaded with
          ``POST /v1/templates/from-build/presign``;
          ``{"kind": "static", "bundle_s3_key", "spa"}``: a folder's files served as they are, with no VM, uploaded as a
          ``.tar.gz`` with ``POST /v1/apps/static/presign``.
        - ``health_path`` (default ``/``); ``health_allow_auth`` lets it answer 401 or 403 and still pass.
        - ``auto_deploy``: deploy on every push to a git app's branch (default on).
        - ``runtime_env``, ``build_env``: ``{"KEY": "value"}``, or ``{"KEY": {"value": "...", "secret": True}}``.
        - ``replicas``: how many VMs the app runs on (1 to 10), each of the whole ``cpu``, ``ram_mb`` and ``disk_gb``.
        - ``sleep_after_minutes``: without traffic for that long (at most 1440) the app sleeps, and the next request wakes
          it; 0 or None: always on.
        - ``access_mode``: ``"public"`` (default), ``"password"`` or ``"token"``; the last two need ``access_secret``, 8 to
          512 characters, never shown again.
        - ``volumes``: path in the app to a volume. One mounted writable must be a shared volume.
        - ``release_cmd``: a command run once for each release before it serves (a migration, say), in a VM of its own. If
          it fails the release does not go live.
        - ``start_cmd``: the program the app starts with, in place of its image's command, word for word: no shell reads it.
        - ``ports``: a port beside ``port``, by name (``{"admin": 9000}``), at most one. The app answers on it at an address
          of its own, which :meth:`get` shows in ``port_urls``, to whom it lets in on the main one.
        """
        return self._release("POST", "/v1/apps", _body(_compact({
            "slug": slug, "port": port, "source": source, "name": name, "health_path": health_path,
            "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "build_env": build_env, "runtime_env": runtime_env,
            "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb, "region": region, "replicas": replicas,
            "sleep_after_minutes": sleep_after_minutes, "access_mode": access_mode, "access_secret": access_secret,
            "volumes": volumes, "release_cmd": release_cmd, "start_cmd": start_cmd, "ports": ports})),
            wait_for_live)

    def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Dict[str, Any] = OMITTED, port: int = OMITTED,
               runtime_env: AppEnv = OMITTED, build_env: AppEnv = OMITTED,
               env_mode: Optional[Literal["replace", "merge"]] = None, health_path: str = OMITTED,
               health_allow_auth: bool = OMITTED, auto_deploy: bool = OMITTED, cpu: Optional[int] = OMITTED,
               ram_mb: Optional[int] = OMITTED, disk_gb: Optional[int] = OMITTED, replicas: int = OMITTED,
               sleep_after_minutes: Optional[int] = OMITTED, access_mode: AppAccessMode = OMITTED,
               access_secret: Optional[str] = OMITTED, volumes: Optional[AppVolumes] = OMITTED,
               release_cmd: Optional[List[str]] = OMITTED, start_cmd: Optional[List[str]] = OMITTED,
               ports: Optional[Dict[str, int]] = OMITTED, wait_for_live: bool = False) -> Dict[str, Any]:
        """Edit the app; the arguments mean what they do in :meth:`create`. One left out is not changed, and ``None``
        clears one that can be empty. An edit of what runs queues a release, and the live one serves until it is replaced;
        the name, ``replicas``, sleep, access and ``auto_deploy`` apply without one.

        ``source={"kind": "image", "token": None}`` removes the login of the image the app has, and deploys nothing.

        ``env_mode`` says how ``runtime_env`` and ``build_env`` apply. ``"replace"`` (the API's default): a plain value the
        edit does not name is removed, a secret it does not name is kept. ``"merge"``: only the keys named change. In both,
        ``None`` removes a key."""
        path = _app(app_id)
        return self._release("PATCH", path, _update_body({
            "name": name, "source": source, "port": port, "runtime_env": runtime_env, "build_env": build_env,
            "health_path": health_path, "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "cpu": cpu,
            "ram_mb": ram_mb, "disk_gb": disk_gb, "replicas": replicas, "sleep_after_minutes": sleep_after_minutes,
            "access_mode": access_mode, "access_secret": access_secret, "volumes": volumes, "release_cmd": release_cmd,
            "start_cmd": start_cmd, "ports": ports}, env_mode), wait_for_live)

    def delete(self, app_id: str) -> Dict[str, Any]:
        """Delete the app, its releases and its VMs."""
        return cast("Dict[str, Any]", _send(self._c, "DELETE", _app(app_id)))

    def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        """Queue a release from the app's source, or from ``source``, which becomes the app's. Starts a stopped app."""
        return self._release("POST", _app(app_id, "deploy"), _compact({"source": source}), wait_for_live)

    def rollback(self, app_id: str, *, to_release: Optional[int] = None, to_deployment_id: Optional[str] = None,
                 wait_for_live: bool = False) -> Dict[str, Any]:
        """Restore an earlier release: the one before the live one, or the one with this number or id. Pushes do not deploy
        again until the next :meth:`deploy`."""
        path = _app(app_id, "rollback")
        return self._release("POST", path, _rollback_body(to_release, to_deployment_id), wait_for_live)

    def stop(self, app_id: str) -> Dict[str, Any]:
        """Stop the app; only a start or a deploy brings it back."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _app(app_id, "stop"), {}))

    def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", _send(self._c, "POST", _app(app_id, "start"), {}))

    def restart(self, app_id: str) -> Dict[str, Any]:
        """A cold restart of the live release."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _app(app_id, "restart"), {}))

    def list_deployments(self) -> List[Dict[str, Any]]:
        """The organization's latest 100 releases across its apps, newest first, each with its ``app``."""
        return cast("List[Dict[str, Any]]", _send(self._c, "GET", "/v1/apps/deployments"))

    def github_install(self) -> Dict[str, Any]:
        """The link (``url``) that installs the GitHub App for this organization, for a signed-in user. A 400
        ``github_app_unconfigured`` where none is set up."""
        return cast("Dict[str, Any]", _send(self._c, "GET", "/v1/apps/github/install"))

    def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        """The app's releases, newest first."""
        return cast("List[Dict[str, Any]]", _send(self._c, "GET", _app(app_id, "deployments")))

    def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        """One release with its whole build log (``build_logs``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _deployment(app_id, deployment_id)))

    def deployment_logs(self, app_id: str, deployment_id: str, *, cursor: Optional[int] = None) -> Dict[str, Any]:
        """A release's build log from ``cursor`` on: ``{"text", "cursor", "done"}``. Pass ``cursor`` back for what comes
        next, until ``done``."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _deployment(app_id, deployment_id, "logs"), query={"cursor": cursor}))

    def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        """Stop a release before it switches the URL (409 once it has)."""
        return cast("Dict[str, Any]", _send(self._c, "POST", _deployment(app_id, deployment_id, "cancel"), {}))

    def exec(self, app_id: str, cmd: List[str], *, cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None,
             timeout_ms: Optional[int] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        """Run a command in the app's live VM (one of them, never all) and answer when it ends: ``exit_code`` (-1 when it has
        none), ``stdout``, ``stderr``, ``duration_ms`` and ``truncated`` (each stream is cut at 1 MiB); ``timed_out`` or ``error`` when it did not
        end or did not run.

        ``cmd`` is the program and its arguments, not a shell line: for one, ``["sh", "-c", line]``. ``env`` is set for this
        command only. It is stopped after ``timeout_ms`` (100 to 85000, default 30000). ``vm`` names the VM; without it one is
        chosen, the same each time while it is healthy. The answer says which (``vm``), and how many more there are (``other_vms``).

        Sent once: when the call fails without an answer, or with a 502 or a 413 ``output_too_large``, the command may have
        run. An app that is asleep or stopped is a 409 ``not_running`` (its ``state`` in the error's body) and is not woken. A
        ``vm`` that does not serve the app is a 404 ``vm_not_found``, with those that do (``vms``) in the error's body, and nothing ran."""
        path = _at(app_id, vm, "exec")
        return cast("Dict[str, Any]", _send(self._c, "POST", path, **_exec(cmd, cwd, env, timeout_ms)))

    def logs(self, app_id: str, *, lines: Optional[int] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        """The last ``lines`` (1 to 2000, default 200) of the running app's output, in ``logs``; ``truncated`` when it printed more.
        Of the VM ``vm``, or of one that is chosen; the answer says which, and how many more there are (``other_vms``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _at(app_id, vm, "logs"), query={"lines": lines}))

    def logs_search(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, q: Optional[str] = None,
                    level: Union[AppLogLevel, Sequence[AppLogLevel], None] = None, vm: Optional[str] = None, release: Optional[int] = None,
                    trace: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None, tail: Optional[str] = None) -> Dict[str, Any]:
        """The app's saved ``lines``, of every VM, also of those that are gone, the newest first.

        They are of the last hour, or between ``since`` and ``until`` (ISO 8601 with an offset or ``Z``, at most 31 days), and
        are narrowed by a text (``q``), ``level`` (one or several), ``vm``, ``release`` (its number) and ``trace``. ``limit`` is 1 to
        1000, default 200. ``older`` of an answer, sent as ``cursor`` with the same filters, goes on where it ended. ``tail``,
        sent as ``tail``, gives what came in since: ask every two seconds or so.

        An installation that saves none answers this, and the five reads below, with a 404 ``telemetry_off``."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "logs", "search"), query=_asked(
            "logs_search", since=since, until=until, q=q, level=level, vm=vm, release=release,
            trace=trace, limit=limit, cursor=cursor, tail=tail)))

    def logs_summary(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, q: Optional[str] = None,
                     level: Union[AppLogLevel, Sequence[AppLogLevel], None] = None, vm: Optional[str] = None, release: Optional[int] = None,
                     trace: Optional[str] = None) -> Dict[str, Any]:
        """How many lines the filters of ``logs_search`` find, by time and level (``buckets``, ``total``), and the ``vms`` that printed them."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "logs", "summary"), query=_asked(
            "logs_summary", since=since, until=until, q=q, level=level, vm=vm, release=release, trace=trace)))

    def requests(self, app_id: str, *, range: Optional[AppMetricsRange] = None, vm: Optional[str] = None,
                 release: Optional[int] = None) -> Dict[str, Any]:
        """The visits the app had over the last hour or over ``range``: how many, how they were answered and how long they waited,
        by time (``points``) and in all (``total``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "requests"),
                                            query=_asked("requests", range=range, vm=vm, release=release)))

    def traces(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, min_ms: Optional[int] = None,
               errors: Optional[bool] = None, route: Optional[str] = None, vm: Optional[str] = None, release: Optional[int] = None,
               sort: Optional[Literal["new", "slow"]] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """The requests the app sent ``traces`` of, over the last hour or between ``since`` and ``until``: those that took at least
        ``min_ms``, only those that failed (``errors``), of one ``route`` (``GET /users/:id``), ``vm`` or ``release``. The newest first, or
        the slowest (``sort="slow"``). ``limit`` is 1 to 100, default 50; ``older``, sent as ``cursor``, goes on where it ended."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "traces"), query=_asked(
            "traces", since=since, until=until, min_ms=min_ms, errors=errors, route=route, vm=vm,
            release=release, sort=sort, limit=limit, cursor=cursor)))

    def trace(self, app_id: str, trace_id: str, *, span: Optional[str] = None) -> Dict[str, Any]:
        """One trace, step by step (``spans``). Of one with more steps than fit (``truncated``), those from ``span`` on. One that is
        not there is a 404 ``trace_not_found``."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "traces", _resource_id_segment(trace_id, "trace id")),
                                            query=_asked("trace", span=span)))

    def telemetry(self, app_id: str) -> Dict[str, Any]:
        """How long the app's logs, requests and measurements are kept, and how much of today's room is used (``signals``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "telemetry")))

    def metrics(self, app_id: str, *, range: Optional[AppMetricsRange] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        """CPU, memory and disk (``points``) over the last hour or over ``range``, of all the app's VMs or of one (``vm``)."""
        return cast("Dict[str, Any]", _send(self._c, "GET", _app(app_id, "metrics"), query=_asked("metrics", range=range, vm=vm)))


class _AsyncAppDomains:
    """``client.apps.domains``: the async mirror of :class:`_AppDomains`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await _send(self._c, "GET", _app(app_id, "domains")))

    async def add(self, app_id: str, hostname: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _app(app_id, "domains"), _hostname(hostname)))

    async def verify(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _domain(app_id, domain_id, "verify"), {}))

    async def remove(self, app_id: str, domain_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "DELETE", _domain(app_id, domain_id)))


class _AsyncAppConnections:
    """``client.apps.connections``: the async mirror of :class:`_AppConnections`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", "/v1/apps/connections"))

    async def create(self, token: str, *, name: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", "/v1/apps/connections", _token(token, name)))

    async def delete(self, connection_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "DELETE", _connection(connection_id)))

    async def repos(self, connection_id: str, *, q: Optional[str] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _connection(connection_id, "repos"), query={"q": q, "cursor": cursor}))


class _AsyncAppPreviews:
    """``client.apps.previews``: the async mirror of :class:`_AppPreviews`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "previews")))

    async def deploy(self, app_id: str, number: int) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _preview(app_id, number), {}))


class _AsyncAppAlerts:
    """``client.apps.alerts``: the async mirror of :class:`_AppAlerts`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "alerts")))

    async def set(self, app_id: str, kind: AppAlertKind, *, on: Optional[bool] = None, threshold: Optional[float] = None,
                  for_minutes: Optional[int] = None, email: Optional[bool] = None, webhook: Optional[bool] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "PUT", _alert(app_id, kind), _alert_body(
            {"on": on, "threshold": threshold, "for_minutes": for_minutes, "email": email, "webhook": webhook})))

    async def reset(self, app_id: str, kind: AppAlertKind) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "DELETE", _alert(app_id, kind)))


class _AsyncAppLogTargets:
    """``client.apps.log_targets``: the async mirror of :class:`_AppLogTargets`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c

    async def list(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _LOG_TARGETS))

    async def create(self, *, format: AppLogFormat, url: str, headers: Optional[Dict[str, str]] = None, app_id: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _LOG_TARGETS, _log_target_body(
            {"format": format, "url": url, "headers": headers, "app_id": app_id})))

    async def update(self, target_id: str, *, url: Optional[str] = None, headers: Optional[Dict[str, str]] = None, resume: bool = False) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "PATCH", _log_target(target_id), _log_target_change(url, headers, resume)))

    async def delete(self, target_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "DELETE", _log_target(target_id)))

    async def test(self, target_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _log_target(target_id, "test"), {}))


class _AsyncApps:
    """``client.apps``: the async mirror of :class:`_Apps`."""

    def __init__(self, c: "AsyncPlatinum") -> None:
        self._c = c
        self.domains = _AsyncAppDomains(c)
        self.connections = _AsyncAppConnections(c)
        self.previews = _AsyncAppPreviews(c)
        self.alerts = _AsyncAppAlerts(c)
        self.log_targets = _AsyncAppLogTargets(c)

    async def _release(self, method: str, path: str, body: Dict[str, Any], wait_for_live: bool) -> Dict[str, Any]:
        try:
            answer = await _send(self._c, method, path, body, **_wait(wait_for_live))
        except ServerError as e:
            raise _waited_error(e, wait_for_live)
        return _live(answer, wait_for_live)

    async def list(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await _send(self._c, "GET", "/v1/apps"))

    async def get(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id)))

    async def create(self, *, slug: str, port: Optional[int] = None, source: Optional[Dict[str, Any]] = None,
                     name: Optional[str] = None, health_path: Optional[str] = None,
                     health_allow_auth: Optional[bool] = None, auto_deploy: Optional[bool] = None,
                     build_env: Optional[AppEnv] = None, runtime_env: Optional[AppEnv] = None, cpu: Optional[int] = None,
                     ram_mb: Optional[int] = None, disk_gb: Optional[int] = None, region: Optional[str] = None,
                     replicas: Optional[int] = None, sleep_after_minutes: Optional[int] = None,
                     access_mode: Optional[AppAccessMode] = None, access_secret: Optional[str] = None,
                     volumes: Optional[AppVolumes] = None, release_cmd: Optional[List[str]] = None,
                     start_cmd: Optional[List[str]] = None, ports: Optional[Dict[str, int]] = None,
                     wait_for_live: bool = False) -> Dict[str, Any]:
        return await self._release("POST", "/v1/apps", _body(_compact({
            "slug": slug, "port": port, "source": source, "name": name, "health_path": health_path,
            "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "build_env": build_env, "runtime_env": runtime_env,
            "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb, "region": region, "replicas": replicas,
            "sleep_after_minutes": sleep_after_minutes, "access_mode": access_mode, "access_secret": access_secret,
            "volumes": volumes, "release_cmd": release_cmd, "start_cmd": start_cmd, "ports": ports})),
            wait_for_live)

    async def update(self, app_id: str, *, name: Optional[str] = OMITTED, source: Dict[str, Any] = OMITTED,
                     port: int = OMITTED, runtime_env: AppEnv = OMITTED, build_env: AppEnv = OMITTED,
                     env_mode: Optional[Literal["replace", "merge"]] = None, health_path: str = OMITTED,
                     health_allow_auth: bool = OMITTED, auto_deploy: bool = OMITTED, cpu: Optional[int] = OMITTED,
                     ram_mb: Optional[int] = OMITTED, disk_gb: Optional[int] = OMITTED, replicas: int = OMITTED,
                     sleep_after_minutes: Optional[int] = OMITTED, access_mode: AppAccessMode = OMITTED,
                     access_secret: Optional[str] = OMITTED, volumes: Optional[AppVolumes] = OMITTED,
                     release_cmd: Optional[List[str]] = OMITTED, start_cmd: Optional[List[str]] = OMITTED,
                     ports: Optional[Dict[str, int]] = OMITTED, wait_for_live: bool = False) -> Dict[str, Any]:
        path = _app(app_id)
        return await self._release("PATCH", path, _update_body({
            "name": name, "source": source, "port": port, "runtime_env": runtime_env, "build_env": build_env,
            "health_path": health_path, "health_allow_auth": health_allow_auth, "auto_deploy": auto_deploy, "cpu": cpu,
            "ram_mb": ram_mb, "disk_gb": disk_gb, "replicas": replicas, "sleep_after_minutes": sleep_after_minutes,
            "access_mode": access_mode, "access_secret": access_secret, "volumes": volumes, "release_cmd": release_cmd,
            "start_cmd": start_cmd, "ports": ports}, env_mode), wait_for_live)

    async def delete(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "DELETE", _app(app_id)))

    async def deploy(self, app_id: str, *, source: Optional[Dict[str, Any]] = None, wait_for_live: bool = False) -> Dict[str, Any]:
        return await self._release("POST", _app(app_id, "deploy"), _compact({"source": source}), wait_for_live)

    async def rollback(self, app_id: str, *, to_release: Optional[int] = None, to_deployment_id: Optional[str] = None,
                       wait_for_live: bool = False) -> Dict[str, Any]:
        path = _app(app_id, "rollback")
        return await self._release("POST", path, _rollback_body(to_release, to_deployment_id), wait_for_live)

    async def stop(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _app(app_id, "stop"), {}))

    async def start(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _app(app_id, "start"), {}))

    async def restart(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _app(app_id, "restart"), {}))

    async def list_deployments(self) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await _send(self._c, "GET", "/v1/apps/deployments"))

    async def github_install(self) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", "/v1/apps/github/install"))

    async def deployments(self, app_id: str) -> List[Dict[str, Any]]:
        return cast("List[Dict[str, Any]]", await _send(self._c, "GET", _app(app_id, "deployments")))

    async def get_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _deployment(app_id, deployment_id)))

    async def deployment_logs(self, app_id: str, deployment_id: str, *, cursor: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _deployment(app_id, deployment_id, "logs"), query={"cursor": cursor}))

    async def cancel_deployment(self, app_id: str, deployment_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "POST", _deployment(app_id, deployment_id, "cancel"), {}))

    async def exec(self, app_id: str, cmd: List[str], *, cwd: Optional[str] = None, env: Optional[Dict[str, str]] = None,
                   timeout_ms: Optional[int] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        path = _at(app_id, vm, "exec")
        return cast("Dict[str, Any]", await _send(self._c, "POST", path, **_exec(cmd, cwd, env, timeout_ms)))

    async def logs(self, app_id: str, *, lines: Optional[int] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _at(app_id, vm, "logs"), query={"lines": lines}))

    async def logs_search(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, q: Optional[str] = None,
                          level: Union[AppLogLevel, Sequence[AppLogLevel], None] = None, vm: Optional[str] = None, release: Optional[int] = None,
                          trace: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None, tail: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "logs", "search"), query=_asked(
            "logs_search", since=since, until=until, q=q, level=level, vm=vm, release=release,
            trace=trace, limit=limit, cursor=cursor, tail=tail)))

    async def logs_summary(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, q: Optional[str] = None,
                           level: Union[AppLogLevel, Sequence[AppLogLevel], None] = None, vm: Optional[str] = None, release: Optional[int] = None,
                           trace: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "logs", "summary"), query=_asked(
            "logs_summary", since=since, until=until, q=q, level=level, vm=vm, release=release, trace=trace)))

    async def requests(self, app_id: str, *, range: Optional[AppMetricsRange] = None, vm: Optional[str] = None,
                       release: Optional[int] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "requests"),
                                            query=_asked("requests", range=range, vm=vm, release=release)))

    async def traces(self, app_id: str, *, since: Optional[str] = None, until: Optional[str] = None, min_ms: Optional[int] = None,
                     errors: Optional[bool] = None, route: Optional[str] = None, vm: Optional[str] = None, release: Optional[int] = None,
                     sort: Optional[Literal["new", "slow"]] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "traces"), query=_asked(
            "traces", since=since, until=until, min_ms=min_ms, errors=errors, route=route, vm=vm,
            release=release, sort=sort, limit=limit, cursor=cursor)))

    async def trace(self, app_id: str, trace_id: str, *, span: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "traces", _resource_id_segment(trace_id, "trace id")),
                                            query=_asked("trace", span=span)))

    async def telemetry(self, app_id: str) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "telemetry")))

    async def metrics(self, app_id: str, *, range: Optional[AppMetricsRange] = None, vm: Optional[str] = None) -> Dict[str, Any]:
        return cast("Dict[str, Any]", await _send(self._c, "GET", _app(app_id, "metrics"), query=_asked("metrics", range=range, vm=vm)))
