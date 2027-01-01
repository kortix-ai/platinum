"""Platinum sandbox environment for Inspect AI (``inspect_ai``).

Run the sandboxed tools of an Inspect eval in Platinum microVMs::

    pip install "platinum-sdk[inspect-ai]"
    inspect eval task.py --sandbox platinum           # PT_TOKEN / PT_API_URL

or in a task::

    Task(dataset=..., solver=..., sandbox="platinum")
    Task(..., sandbox=("platinum", "compose.yaml"))
    Task(..., sandbox=SandboxEnvironmentSpec("platinum", PlatinumSandboxEnvironmentConfig(image="python:3.12-slim")))

Installing the package registers ``platinum`` through Inspect's ``inspect_ai``
entry point. Each sample gets its own sandbox, created at sample start and
deleted when the sample ends. ``import platinum`` never imports this module or
``inspect_ai``.

What a sample's sandbox boots from:

- no config: the ``pt-base`` template (Debian, Python 3.12);
- a :class:`PlatinumSandboxEnvironmentConfig`: its ``template``, or its
  ``image``, which Platinum builds inline and caches on first use;
- a compose file (or ``ComposeConfig``) with one service: the service's
  ``image``, or its ``build`` Dockerfile, translated into template steps
  (``FROM``, ``RUN``, ``ENV``, ``ARG``, ``WORKDIR``, ``USER`` and ``COPY``/``ADD``
  of local files up to 256 KiB each). ``user``, ``working_dir``,
  ``environment``, ``cpus``/``mem_limit``/``deploy.resources`` and
  ``network_mode: none`` map to the sandbox, and an ``x-platinum`` block sets
  any :class:`PlatinumSandboxEnvironmentConfig` field (``template`` among them);
- a Dockerfile: the same translation.

``exec`` runs the command in the sample's working directory, as the default
user unless ``user`` is given (a name or ``name:group`` with ``runuser``, a UID
or ``uid:gid`` with ``setpriv``). The command runs in a session of its own, so
what it starts in the background (Inspect's tools server) outlives the call, as
with ``docker exec``; a timeout stops the command's process group. A timeout up
to 70 s is one ``POST /exec``; a longer one, or none, runs as a managed process
whose output goes to files in the guest and is read back. ``read_file`` and
``write_file`` use the filesystem API as root, and run ``head``/``cat`` as the
user when the user is another one, so the user's permissions decide.

Not applied: the ``USER``, ``WORKDIR`` and ``ENTRYPOINT`` built into a base image
(set ``user`` and ``working_dir``), compose ``command``, ``ports`` and
``volumes``, and more than one service.
"""

from __future__ import annotations

import errno
import getpass
import hashlib
import logging
import math
import os
import posixpath
import re
import shlex
import socket
import time
import uuid
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Dict, List, Literal, NamedTuple, Optional, Tuple, Union, cast, overload

try:
    import anyio
    from inspect_ai.util import (
        ComposeConfig,
        ComposeService,
        ExecResult,
        OutputLimitExceededError,
        SandboxConnection,
        SandboxEnvironment,
        SandboxEnvironmentConfigType,
        SandboxEnvironmentLimits,
        SandboxTimeoutError,
        SandboxUnavailableError,
        SandboxUserUnsupportedError,
        is_compose_yaml,
        is_dockerfile,
        parse_compose_yaml,
        sandboxenv,
    )
    from pydantic import BaseModel, Field
except ImportError as _import_error:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "platinum.inspect_ai requires the optional `inspect-ai` dependency "
        "(Python 3.10+). Install it with: pip install 'platinum-sdk[inspect-ai]'"
    ) from _import_error

from . import NotFoundError, PlatinumError, PlatinumTimeoutError, Template, _resource_id_segment
from .aio import AsyncPlatinum, AsyncSandbox

__all__ = [
    "DEFAULT_TEMPLATE",
    "PlatinumSandboxEnvironment",
    "PlatinumSandboxEnvironmentConfig",
]

logger = logging.getLogger(__name__)

#: What a sample boots from when the config names no template and no image.
DEFAULT_TEMPLATE = "pt-base"

# The longest deadline one POST /exec serves; beyond it, a managed process.
_EXEC_MAX_S = 80
# The timeout of the cat/head a file operation as another user runs: one exec request.
_FILE_AS_USER_TIMEOUT_S = 60
# Client-side slack past the guest-side deadline, so the guest answers first.
_EXEC_HTTP_GRACE_S = 15.0
# How long a create may wait: an inline image is built on its first use.
_CREATE_WAIT_MS = 120_000
_CREATE_BUILD_WAIT_MS = 900_000
_FILE_TIMEOUT_S = 600.0
_RANGE_READ_BYTES = 50 * 1024 * 1024  # GET /files?offset&limit cap per range
_MAX_COPY_BYTES = 256 * 1024  # one template `copy` step
# The metadata that marks a sandbox as made by this provider (cli_cleanup finds them by it).
_CREATED_BY = "inspect-ai"
_CLEANUP_DELETE_S = 30  # how long a sample's cleanup waits for its delete
_NAME_MAX = 63

# Every command runs under this script, as root. Inspect asks a provider to
# launch what it inserts ahead of the command by absolute path, so nothing here
# comes from the image's PATH: the shell is /bin/sh, the user switch
# /usr/sbin/runuser or /usr/bin/setpriv, the rest are shell builtins.
#
# $1 is the working directory; $2 a file to read stdin from ("" for /dev/null);
# $3 and $4 files for stdout and stderr ("" keeps the call's own); $5 the user
# ("" stays root); $6 a file of `export NAME='value'` lines ("" for none); $7
# the timeout in seconds ("" for none); $8 a file for the command's pid; $9
# setsid's path ("" when the image has none); then the command. The stdin and
# env files sit in a root-only directory and are removed once read, so no other
# user sees them, and no value lands in a process's argv.
#
# The command runs in a session of its own (setsid), as docker exec runs it
# apart from the call: Platinum stops the call's process group when the call
# returns, and a server the command starts in the background (Inspect's tools
# server) must outlive it. The script then enforces the timeout itself, as
# Docker's `timeout` does: TERM to the command's process group, KILL 2 s later.
# The watcher holds none of the call's output pipes (fd 9 is the call's stderr),
# and stopping it stops its sleep: $! names the sleep from the moment it starts,
# where a variable set on the next line would not yet. The command runs in a
# child the shell waits for in the foreground (an asynchronous child would start
# with SIGINT ignored), so a signal death reads 128+N; the shell's own report of
# it goes to its stderr, /dev/null by then.
_EXEC_SCRIPT = """\
if [ -n "$2" ]; then exec <"$2" || exit 125; /bin/rm -f -- "$2"; else exec </dev/null; fi
if [ -n "$3" ]; then exec >"$3" || exit 125; fi
if [ -n "$4" ]; then exec 2>"$4" || exit 125; fi
cd -- "$1" || exit 125
user=$5 envf=$6 limit=$7 pidf=$8 setsid=$9
shift 9
if [ -n "$envf" ]; then . "$envf" || exit 125; /bin/rm -f -- "$envf"; fi
case $user in
'') ;;
*[!0-9:]*)
  if [ -x /usr/sbin/runuser ]; then r=/usr/sbin/runuser; elif [ -x /sbin/runuser ]; then r=/sbin/runuser
  else echo "inspect-exec: cannot run as $user: the image has no runuser (util-linux)" >&2; exit 125; fi
  case $user in
  *:*) set -- "$r" -u "${user%%:*}" -g "${user#*:}" -- "$@" ;;
  *) set -- "$r" -u "$user" -- "$@" ;;
  esac ;;
*)
  if [ -x /usr/bin/setpriv ]; then r=/usr/bin/setpriv; elif [ -x /bin/setpriv ]; then r=/bin/setpriv
  else echo "inspect-exec: cannot run as $user: the image has no setpriv (util-linux)" >&2; exit 125; fi
  uid=${user%%:*} gid=${user#*:}
  if [ "$gid" = "$user" ]; then
    gid=0
    while IFS=: read -r n x u g rest; do if [ "$u" = "$uid" ]; then gid=$g; break; fi; done </etc/passwd
  fi
  set -- "$r" --reuid="$uid" --regid="$gid" --clear-groups -- "$@" ;;
esac
exec 9>&2 2>/dev/null
watcher=
if [ -n "$setsid" ] && [ -n "$limit" ]; then
  ( trap 'kill "$!"; exit 0' TERM; /bin/sleep "$limit" & wait "$!" || exit 0
    read -r p <"$pidf" && kill -s TERM -- "-$p"; /bin/sleep 2; kill -s KILL -- "-$p" ) </dev/null >/dev/null 2>&1 9>&- &
  watcher=$!
fi
( exec /bin/sh -c 'echo $$ >"$1"; shift; exec "$@"' inspect-exec "${pidf:-/dev/null}" $setsid "$@" 2>&9 9>&- )
status=$?
if [ -n "$watcher" ]; then kill "$watcher"; fi
if [ -n "$pidf" ]; then /bin/rm -f -- "$pidf"; fi
exit $status
"""
_EXEC_NAME = "inspect-exec"
_EXEC_FAILED = 125  # the script itself failed (a redirect, the working directory, the user switch)
_CANNOT_RUN_AS = _EXEC_NAME + ": cannot run as "
# Platinum's own deadline sits this far past the script's, as a backstop.
_DEADLINE_GRACE_S = 10
# Kills the command's process group, from the pid the script wrote ($1), when a call is abandoned.
_KILL_SESSION_SCRIPT = 'read -r p <"$1" && kill -s KILL -- "-$p"'
_ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# A fixed PATH for the helper scripts that run as another user.
_SYSTEM_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# $1 the scratch directory (root only), $2 the working directory to create ("" for where exec starts).
# Prints the working directory, then setsid's path when the image has one.
_PREPARE_SCRIPT = (
    '/bin/mkdir -m 700 -- "$1" || exit 1; '
    'if [ -n "$2" ]; then /bin/mkdir -p -- "$2" && echo "$2" || exit 1; else pwd; fi; '
    'for s in /usr/bin/setsid /bin/setsid; do if [ -x "$s" ]; then echo "$s"; break; fi; done'
)
_WRITE_AS_USER = _SYSTEM_PATH + '; d=$(dirname -- "$1") && mkdir -p -- "$d" && cat > "$1"'
# head, not cat: one byte past the limit is enough to know the file is over it.
_READ_AS_USER = _SYSTEM_PATH + '; exec head -c "$2" -- "$1"'


class PlatinumSandboxEnvironmentConfig(BaseModel, frozen=True):
    """What one sample's Platinum sandbox boots from and how it runs.

    Pass it as the config of ``SandboxEnvironmentSpec("platinum", ...)``, or set
    the same keys in a compose file's ``x-platinum`` block.
    """

    template: Optional[str] = None
    """A template name or id. ``pt-base`` when neither this nor ``image`` is set."""
    image: Optional[str] = None
    """A pinned Docker image (``python:3.12-slim``), built inline on first use and cached."""
    cpu: Optional[int] = None
    """vCPUs. The template's default when unset."""
    ram_mb: Optional[int] = None
    """Memory in MiB. The template's default when unset."""
    disk_gb: Optional[int] = None
    """Disk in GiB. The template's default when unset."""
    region: Optional[str] = None
    """Region to create in (``eu``, ``us-east``...). The organization's default when unset."""
    allow_internet_access: bool = True
    """``False`` gives the sandbox no route out, from its first boot (``network_mode: none``)."""
    env: Dict[str, str] = Field(default_factory=dict)
    """Environment variables of every command."""
    user: Optional[str] = None
    """The user commands and file operations run as by default (a name). Root when unset."""
    working_dir: Optional[str] = None
    """Absolute directory relative paths resolve against, created if missing. The template's own when unset."""
    ttl_seconds: Optional[int] = None
    """A hard lifetime (60 to 86400): the sandbox is deleted this long after its create, whatever happens to the eval."""
    metadata: Dict[str, str] = Field(default_factory=dict)
    """Extra sandbox metadata."""

    def __hash__(self) -> int:
        # Inspect keys its per-config state by the config, and dict fields do not hash.
        return hash(self.model_dump_json())


class _Spec(NamedTuple):
    """A config resolved into a sandbox create and the defaults of its commands."""

    create: Dict[str, Any]
    user: Optional[str]
    working_dir: Optional[str]
    builds_image: bool


# ── config resolution ────────────────────────────────────────────────────────


def _resolve_config(config: Optional[SandboxEnvironmentConfigType]) -> _Spec:
    if config is None:
        return _spec_from_model(PlatinumSandboxEnvironmentConfig())
    if isinstance(config, PlatinumSandboxEnvironmentConfig):
        return _spec_from_model(config)
    if isinstance(config, ComposeConfig):
        return _spec_from_compose(config, None)
    if isinstance(config, str):
        if is_dockerfile(config):
            path = Path(config)
            template, user, workdir = _template_from_dockerfile(path, path.parent, {})
            return _spec_from_model(PlatinumSandboxEnvironmentConfig(user=user, working_dir=workdir), image=template)
        if is_compose_yaml(config):
            return _spec_from_compose(parse_compose_yaml(config, multiple_services=True), Path(config).parent)
    raise ValueError(
        f"Unrecognized Platinum sandbox config: {config!r}. Expected a PlatinumSandboxEnvironmentConfig, "
        "a compose file, a ComposeConfig, a Dockerfile, or nothing."
    )


def _spec_from_model(cfg: PlatinumSandboxEnvironmentConfig, *, image: Optional[Template] = None) -> _Spec:
    if cfg.template is not None and (cfg.image is not None or image is not None):
        raise ValueError("A Platinum sandbox config takes a template or an image, not both")
    create: Dict[str, Any] = {}
    if image is None and cfg.image is not None:
        image = Template.from_image(cfg.image)
    if image is not None:
        create["image"] = image
    else:
        create["template"] = cfg.template or DEFAULT_TEMPLATE
    for key in ("cpu", "ram_mb", "disk_gb", "region", "ttl_seconds"):
        value = getattr(cfg, key)
        if value is not None:
            create[key] = value
    if not cfg.allow_internet_access:
        create["allow_internet_access"] = False
    if cfg.env:
        create["env"] = dict(cfg.env)
    if cfg.metadata:
        create["metadata"] = dict(cfg.metadata)
    if cfg.working_dir is not None and not cfg.working_dir.startswith("/"):
        raise ValueError(f"working_dir must be an absolute path, got {cfg.working_dir!r}")
    user = cfg.user or None
    return _Spec(create=create, user=None if user == "root" else user, working_dir=cfg.working_dir,
                 builds_image=image is not None)


def _default_service(config: ComposeConfig) -> ComposeService:
    services = config.services
    if len(services) != 1:
        raise ValueError(
            f"A Platinum sandbox runs one machine per sample, and this compose config has {len(services)} "
            f"services ({', '.join(services)}). Give it one service."
        )
    return next(iter(services.values()))


def _spec_from_compose(config: ComposeConfig, compose_dir: Optional[Path]) -> _Spec:
    service = _default_service(config)
    extension = (config.extensions or {}).get("x-platinum") or {}
    extension = {**extension, **((service.extensions or {}).get("x-platinum") or {})}
    if not isinstance(extension, dict):
        raise ValueError("x-platinum must be a mapping")
    fields: Dict[str, Any] = {}
    image: Optional[Template] = None
    if "template" not in extension and "image" not in extension:
        if service.build is not None:
            context, dockerfile, args = _build_paths(service.build, compose_dir or Path.cwd())
            image, user, workdir = _template_from_dockerfile(dockerfile, context, args)
            if user is not None:
                fields["user"] = user
            if workdir is not None:
                fields["working_dir"] = workdir
        elif service.image:
            fields["image"] = service.image
        else:
            raise ValueError("The compose service needs an image, a build, or x-platinum.template")
    cpu = _service_cpus(service)
    if cpu is not None:
        fields["cpu"] = cpu
    ram_mb = _service_memory_mb(service)
    if ram_mb is not None:
        fields["ram_mb"] = ram_mb
    env = _service_environment(service)
    if env:
        fields["env"] = env
    if service.user:
        fields["user"] = service.user.split(":", 1)[0]
    if service.working_dir:
        fields["working_dir"] = service.working_dir
    if service.network_mode == "none":
        fields["allow_internet_access"] = False
    for unsupported in ("volumes", "ports", "devices"):
        if getattr(service, unsupported, None):
            logger.warning("Platinum sandbox: compose `%s` is not applied", unsupported)
    merged_env = {**fields.get("env", {}), **(extension.get("env") or {})}
    fields.update(extension)
    if merged_env:
        fields["env"] = {str(k): str(v) for k, v in merged_env.items()}
    return _spec_from_model(PlatinumSandboxEnvironmentConfig(**fields), image=image)


def _build_paths(build: Any, compose_dir: Path) -> Tuple[Path, Path, Dict[str, str]]:
    if isinstance(build, str):
        context, dockerfile, args = build, "Dockerfile", None
    else:
        context = build.context or "."
        dockerfile = build.dockerfile or "Dockerfile"
        args = getattr(build, "args", None)
    context_path = (compose_dir / context).resolve()
    dockerfile_path = (context_path / dockerfile).resolve()
    if not dockerfile_path.exists():
        raise FileNotFoundError(f"Dockerfile not found: {dockerfile_path}")
    build_args: Dict[str, str] = {}
    if isinstance(args, dict):
        build_args = {str(k): str(v) for k, v in args.items() if v is not None}
    elif isinstance(args, list):
        for item in args:
            key, sep, value = str(item).partition("=")
            if sep:
                build_args[key] = value
    return context_path, dockerfile_path, build_args


def _service_cpus(service: ComposeService) -> Optional[int]:
    raw: Any = None
    resources = service.deploy.resources if service.deploy and service.deploy.resources else None
    if resources is not None and resources.limits and resources.limits.cpus:
        raw = resources.limits.cpus
    elif resources is not None and resources.reservations and resources.reservations.cpus:
        raw = resources.reservations.cpus
    elif service.cpus:
        raw = service.cpus
    return max(1, math.ceil(float(raw))) if raw is not None else None


def _service_memory_mb(service: ComposeService) -> Optional[int]:
    raw: Any = None
    resources = service.deploy.resources if service.deploy and service.deploy.resources else None
    if resources is not None and resources.limits and resources.limits.memory:
        raw = resources.limits.memory
    elif resources is not None and resources.reservations and resources.reservations.memory:
        raw = resources.reservations.memory
    elif service.mem_limit:
        raw = service.mem_limit
    return _memory_mb(raw) if raw is not None else None


_MEMORY_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$", re.IGNORECASE)


def _memory_mb(value: Any) -> int:
    """A compose memory size (``512m``, ``2g``, ``1.5GiB``, bytes) in MiB."""
    if isinstance(value, (int, float)):
        return max(1, math.ceil(float(value) / (1024 * 1024)))
    match = _MEMORY_RE.match(str(value))
    if match is None:
        raise ValueError(f"Unrecognized memory size: {value!r}")
    number, unit = float(match.group(1)), match.group(2).lower()
    scale = {"": 1 / (1024 * 1024), "k": 1 / 1024, "m": 1, "g": 1024, "t": 1024 * 1024}[unit]
    return max(1, math.ceil(number * scale))


def _service_environment(service: ComposeService) -> Dict[str, str]:
    env: Dict[str, str] = {}
    raw = service.environment
    if isinstance(raw, dict):
        env = {str(k): str(v) for k, v in raw.items() if v is not None}
    elif isinstance(raw, list):
        for item in raw:
            key, sep, value = str(item).partition("=")
            if sep:
                env[key] = value
    return env


# ── Dockerfile translation ───────────────────────────────────────────────────

_IGNORED_INSTRUCTIONS = frozenset(
    {"CMD", "ENTRYPOINT", "EXPOSE", "LABEL", "MAINTAINER", "HEALTHCHECK", "STOPSIGNAL", "VOLUME"}
)
# `\$`, `${NAME}` / `${NAME<op>word}`, any other `${...}`, `$NAME`.
_VAR_RE = re.compile(
    r"\\\$|\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([^}]*))?\}|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))"
)
# BuildKit predefines these in the global scope (a stage sees them after `ARG NAME`). Platinum hosts are x86_64.
_PLATFORM_ARGS = {"TARGETPLATFORM": "linux/amd64", "TARGETOS": "linux", "TARGETARCH": "amd64", "TARGETVARIANT": "",
                  "BUILDPLATFORM": "linux/amd64", "BUILDOS": "linux", "BUILDARCH": "amd64", "BUILDVARIANT": ""}


def _dockerfile_instructions(text: str) -> List[Tuple[str, str]]:
    """``(INSTRUCTION, arguments)`` pairs, with continuation lines joined and comments dropped."""
    out: List[Tuple[str, str]] = []
    pending = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not pending and (not line or line.startswith("#")):
            continue
        if pending and line.startswith("#"):
            continue
        if line.endswith("\\"):
            pending += line[:-1].rstrip() + " "
            continue
        line = pending + line
        pending = ""
        if not line.strip():
            continue
        word, _, rest = line.strip().partition(" ")
        out.append((word.upper(), rest.strip()))
    if pending.strip():
        word, _, rest = pending.strip().partition(" ")
        out.append((word.upper(), rest.strip()))
    return out


def _substitute(value: str, variables: Dict[str, str]) -> str:
    """Docker's variable replacement: an unset name is empty; ``${X:-w}``, ``${X-w}``,
    ``${X:+w}`` and ``${X+w}`` as in the shell; ``\\$`` is a literal ``$``. Other forms
    are refused rather than replaced wrongly."""

    def replace(match: "re.Match[str]") -> str:
        if match.group(0) == "\\$":
            return "$"
        if match.group(4) is not None:
            raise ValueError(f"Dockerfile variable form ${{{match.group(4)}}} is not supported")
        name = match.group(1) or match.group(5)
        op, word = match.group(2), match.group(3)
        if word is not None and "${" in word:
            raise ValueError(f"nested Dockerfile variables in ${{{name}{op}{word}}} are not supported")
        current = variables.get(name)
        word = _substitute(word, variables) if word else ""
        if op is None:
            return current or ""
        if op == ":-":
            return current if current else word
        if op == "-":
            return current if current is not None else word
        if op == ":+":
            return word if current else ""
        return word if current is not None else ""  # "+"

    return _VAR_RE.sub(replace, value)


def _exec_form(arguments: str) -> Optional[List[str]]:
    if not arguments.startswith("["):
        return None
    import json

    try:
        parsed = json.loads(arguments)
    except ValueError:
        return None
    return [str(p) for p in parsed] if isinstance(parsed, list) else None


def _key_values(arguments: str) -> List[Tuple[str, str]]:
    """``ENV``/``ARG`` pairs: ``K=V K2="v 2"`` or the legacy ``K value``."""
    parts = shlex.split(arguments)
    if parts and "=" not in parts[0]:
        return [(parts[0], " ".join(parts[1:]))]
    pairs = []
    for part in parts:
        key, _, value = part.partition("=")
        pairs.append((key, value))
    return pairs


def _arg_declarations(arguments: str) -> List[Tuple[str, Optional[str]]]:
    """``ARG`` names with their defaults, None for a name declared without one."""
    out: List[Tuple[str, Optional[str]]] = []
    for part in shlex.split(arguments):
        key, sep, value = part.partition("=")
        out.append((key, value if sep else None))
    return out


def _dockerignore(context: Path) -> List[Tuple[bool, str]]:
    """The context's ``.dockerignore`` as ``(exception, pattern)`` pairs, in order."""
    path = context / ".dockerignore"
    if not path.is_file():
        return []
    patterns: List[Tuple[bool, str]] = []
    for raw in path.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        exception = line.startswith("!")
        line = posixpath.normpath(line[1:].strip() if exception else line).lstrip("/")
        if line and line != ".":
            patterns.append((exception, line))
    return patterns


def _pattern_regex(pattern: str) -> "re.Pattern[str]":
    """A ``.dockerignore`` pattern (Go filepath.Match, plus ``**``) as a regex."""
    out, i = [], 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
            if pattern.startswith("/", i):
                out.append("/?")
                i += 1
            continue
        if c == "*":
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        elif c == "[":
            end = pattern.find("]", i + 1)
            if end == -1:
                out.append(re.escape(c))
            else:
                body = pattern[i + 1:end].replace("\\", "\\\\")
                out.append("[" + ("^" + body[1:] if body.startswith("^") else body) + "]")
                i = end
        elif c == "\\" and i + 1 < len(pattern):
            i += 1
            out.append(re.escape(pattern[i]))
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("".join(out))


def _ignored(relative: str, patterns: List[Tuple[bool, str]]) -> bool:
    """Whether ``.dockerignore`` leaves a context path out: the last pattern that
    matches it, or one of its parent directories, decides."""
    if not patterns:
        return False
    parts = relative.split("/")
    prefixes = ["/".join(parts[:n]) for n in range(1, len(parts) + 1)]
    excluded = False
    for exception, pattern in patterns:
        regex = _pattern_regex(pattern)
        if any(regex.fullmatch(prefix) for prefix in prefixes):
            excluded = not exception
    return excluded


def _template_from_dockerfile(
    dockerfile: Path, context: Path, build_args: Dict[str, str]
) -> Tuple[Template, Optional[str], Optional[str]]:
    """A Platinum template from a Dockerfile, and the user and working directory
    its last ``USER`` and ``WORKDIR`` give the container.

    Platinum builds templates from steps, not Dockerfiles, so this translates
    the single-stage subset that most eval images use and refuses the rest by
    name, rather than building something else. As in Docker, ``ARG`` and
    ``ENV`` values are substituted into ``FROM``, ``ENV``, ``WORKDIR``,
    ``USER`` and ``COPY``, and a ``RUN`` sees the stage's build arguments as
    variables.
    """
    global_args: Dict[str, str] = dict(_PLATFORM_ARGS)
    stage_args: Dict[str, str] = {}
    ignore = _dockerignore(context)
    env: Dict[str, str] = {}
    template: Optional[Template] = None
    user: Optional[str] = None
    workdir = "/"
    workdir_set = False
    for instruction, arguments in _dockerfile_instructions(dockerfile.read_text()):
        if instruction == "ARG":
            for key, default in _arg_declarations(arguments):
                # A build argument wins; then the declared default; an ARG with neither stays unset.
                if template is None:
                    value = build_args.get(key, _substitute(default, global_args) if default is not None else None)
                    if value is not None:
                        global_args[key] = value
                else:
                    if key in build_args:
                        stage_args[key] = build_args[key]
                    elif default is not None:
                        stage_args[key] = _substitute(default, {**stage_args, **env})
                    elif key in global_args:
                        stage_args[key] = global_args[key]
            continue
        if instruction == "FROM":
            if template is not None:
                raise ValueError(f"{dockerfile}: multi-stage builds are not supported by the Platinum sandbox")
            words = [w for w in _substitute(arguments, global_args).split() if not w.startswith("--")]
            if not words:
                raise ValueError(f"{dockerfile}: FROM needs an image")
            template = Template.from_image(words[0])
            continue
        if template is None:
            raise ValueError(f"{dockerfile}: {instruction} before FROM")
        variables = {**stage_args, **env}
        if instruction in _IGNORED_INSTRUCTIONS:
            continue
        if instruction == "RUN":
            argv = _exec_form(arguments)
            command = shlex.join(argv) if argv is not None else arguments
            if command.startswith("--"):
                raise ValueError(f"{dockerfile}: RUN options ({command.split()[0]}) are not supported")
            build_vars = {k: v for k, v in stage_args.items() if k not in env}
            if build_vars:
                command = "export " + " ".join(f"{k}={shlex.quote(v)}" for k, v in build_vars.items()) + "; " + command
            template.run_cmd(command)
        elif instruction == "ENV":
            # shlex would take `\$` for `$` before substitution sees it: hold it apart.
            for key, value in _key_values(arguments.replace("\\$", "\0")):
                env[key] = _substitute(value, variables).replace("\0", "$")
                variables[key] = env[key]
                template.env(key, env[key])
        elif instruction == "WORKDIR":
            workdir = posixpath.normpath(posixpath.join(workdir, _substitute(arguments, variables).strip()))
            workdir_set = True
            template.workdir(workdir)
        elif instruction == "USER":
            user = _substitute(arguments, variables).strip()
            template.user(user)
        elif instruction in ("COPY", "ADD"):
            # COPY makes root-owned files whatever the USER; the steps that place them run as root.
            as_root = user not in (None, "root", "0")
            if as_root:
                template.user("root")
            _copy_into(template, instruction, _substitute(arguments, variables), context, workdir, dockerfile,
                       ignore)
            if as_root and user is not None:
                template.user(user)
        else:
            raise ValueError(f"{dockerfile}: {instruction} is not supported by the Platinum sandbox")
    if template is None:
        raise ValueError(f"{dockerfile}: no FROM")
    return template, (None if user in (None, "root", "0") else user), (workdir if workdir_set else None)


_ARCHIVE_SUFFIXES = (".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz")


def _copy_into(template: Template, instruction: str, arguments: str, context: Path, workdir: str,
               dockerfile: Path, ignore: List[Tuple[bool, str]]) -> None:
    argv = _exec_form(arguments)
    words = argv if argv is not None else shlex.split(arguments)
    chown: Optional[str] = None
    chmod: Optional[str] = None
    paths: List[str] = []
    for word in words:
        if word.startswith("--chown="):
            chown = word.split("=", 1)[1]
        elif word.startswith("--chmod="):
            chmod = word.split("=", 1)[1]
        elif word.startswith("--"):
            raise ValueError(f"{dockerfile}: {instruction} {word.split('=')[0]} is not supported")
        else:
            paths.append(word)
    if len(paths) < 2:
        raise ValueError(f"{dockerfile}: {instruction} needs a source and a destination")
    sources, raw_destination = paths[:-1], paths[-1]
    destination = posixpath.normpath(posixpath.join(workdir, raw_destination))
    # Docker copies a file INTO the destination when it is a directory: one it
    # names as such, or one that exists in the image, which only the build knows.
    into_directory = (raw_destination.endswith(("/", "/.")) or raw_destination in (".", "..")
                      or len(sources) > 1)
    root = context.resolve()

    def inside(path: Path) -> bool:
        resolved = path.resolve()
        return resolved == root or root in resolved.parents

    copied: List[str] = []
    for source in sources:
        if "://" in source:
            raise ValueError(f"{dockerfile}: {instruction} from a URL is not supported")
        if instruction == "ADD" and source.endswith(_ARCHIVE_SUFFIXES):
            raise ValueError(f"{dockerfile}: ADD of an archive (extracted by Docker) is not supported; use RUN tar")
        pattern = any(c in source for c in "*?[")
        matches = sorted(root.glob(source)) if pattern else [root / source]
        if pattern and len(matches) > 1:
            into_directory = True
        for match in matches:
            relative = os.path.relpath(os.path.normpath(match), root).replace(os.sep, "/")
            if relative.startswith("../") or relative == "..":
                raise ValueError(f"{dockerfile}: {source} is outside the build context")
            if relative != "." and _ignored(relative, ignore):
                if pattern:
                    continue
                raise FileNotFoundError(f"{dockerfile}: {instruction} source {source} is excluded by .dockerignore")
            # As BuildKit does, a source named itself is followed if it is a link, inside the context only.
            if not inside(match):
                raise ValueError(f"{dockerfile}: {source} links outside the build context")
            if not match.exists():
                raise FileNotFoundError(f"{dockerfile}: {instruction} source not found: {match}")
            if match.is_dir():  # as in Docker, the directory's contents, not the directory
                base = match.resolve()
                for dirpath, dirnames, filenames in os.walk(base):  # links are not followed
                    for name in sorted(dirnames + filenames):
                        entry = Path(dirpath) / name
                        rel_in = entry.relative_to(base).as_posix()
                        rel_ctx = os.path.relpath(entry, root).replace(os.sep, "/")
                        if _ignored(rel_ctx, ignore):
                            # An excluded directory is still walked when an exception could bring back
                            # something under it, as Docker does.
                            if name in dirnames and not any(exception for exception, _ in ignore):
                                dirnames.remove(name)
                            continue
                        target = posixpath.join(destination, rel_in)
                        if entry.is_symlink():  # a link stays a link, as Docker copies it
                            template.run_cmd(f"mkdir -p {shlex.quote(posixpath.dirname(target))} && "
                                             f"ln -sfn {shlex.quote(os.readlink(entry))} {shlex.quote(target)}")
                            copied.append(target)
                            if name in dirnames:
                                dirnames.remove(name)
                        elif name in filenames:
                            _copy_file(template, entry, target, chmod, dockerfile)
                            copied.append(target)
            elif into_directory:
                target = posixpath.join(destination, match.name)
                _copy_file(template, match.resolve(), target, chmod, dockerfile)
                copied.append(target)
            else:
                # Staged at a path named by the destination (template steps are a cache key), then
                # moved into the destination if the image has a directory there, else onto it.
                staged_dir = "/tmp/.pt-copy-" + hashlib.sha256(destination.encode()).hexdigest()[:12]
                staged = posixpath.join(staged_dir, match.name)
                _copy_file(template, match.resolve(), staged, chmod, dockerfile)
                dest, staged_q = shlex.quote(destination), shlex.quote(staged)
                template.run_cmd(
                    f"if [ -d {dest} ]; then mv {staged_q} {dest}/; "
                    f'else mkdir -p "$(dirname {dest})" && mv {staged_q} {dest}; fi && rmdir {shlex.quote(staged_dir)}'
                )
                copied.append(destination)
    if chown and copied:
        template.run_cmd("chown -h " + shlex.quote(chown) + " -- " + " ".join(shlex.quote(p) for p in copied))


def _copy_file(template: Template, source: Path, target: str, chmod: Optional[str], dockerfile: Path) -> None:
    if source.stat().st_size > _MAX_COPY_BYTES:
        raise ValueError(
            f"{dockerfile}: {source} is over the 256 KiB a template copy step takes. Fetch it in a RUN step, "
            "or write it with sandbox().write_file() at sample start."
        )
    mode = chmod if chmod is not None else format(source.stat().st_mode & 0o777, "o")
    template.copy(source.read_bytes(), target, mode=mode)


# ── naming and run tracking ──────────────────────────────────────────────────

_SLUG_RE = re.compile(r"[^a-z0-9_-]+")
_running: ContextVar[List[Tuple[str, Optional[str]]]] = ContextVar("platinum_inspect_running")
_run_id: ContextVar[str] = ContextVar("platinum_inspect_run_id")


def _slug(value: Any, limit: int) -> str:
    return _SLUG_RE.sub("-", str(value).lower()).strip("-_")[:limit].rstrip("-_")


def _sandbox_name(task_name: str, metadata: Dict[str, Any]) -> str:
    """``inspect-<task>-<sample>-<hex>``, within Platinum's 63 characters."""
    parts = ["inspect"]
    task = _slug(task_name, 24)
    if task:
        parts.append(task)
    sample = metadata.get("__sample_id__")
    if sample is not None:
        sample_slug = _slug(sample, 20)
        if sample_slug:
            parts.append(sample_slug)
    parts.append(uuid.uuid4().hex[:8])
    return "-".join(parts)[:_NAME_MAX]


def _owner() -> str:
    """Who made a sandbox, as a hash of this user and machine (cli_cleanup deletes only those)."""
    try:
        user = getpass.getuser()
    except Exception:
        user = ""
    return hashlib.sha256(f"{user}@{socket.gethostname()}".encode()).hexdigest()[:16]


def _running_list() -> List[Tuple[str, Optional[str]]]:
    try:
        return _running.get()
    except LookupError:
        running: List[Tuple[str, Optional[str]]] = []
        _running.set(running)
        return running


def _current_run_id() -> str:
    try:
        return _run_id.get()
    except LookupError:
        run_id = uuid.uuid4().hex
        _run_id.set(run_id)
        return run_id


# ── errors ───────────────────────────────────────────────────────────────────


def _raise_for_file_error(error: PlatinumError, file: str, *, writing: bool) -> None:
    """Raise the Python error Inspect expects for a filesystem API refusal."""
    code = error.code or ""
    text = str(error).lower()
    if code in ("sandbox_not_running", "sandbox_not_found"):
        raise SandboxUnavailableError(f"The Platinum sandbox cannot serve files: {error}") from error
    if code == "not_a_file" or (error.status == 404 and "is a directory" in text):
        raise IsADirectoryError(errno.EISDIR, "Is a directory", file) from error
    if code == "permission_denied" or "permission denied" in text:
        raise PermissionError(errno.EACCES, "Permission denied", file) from error
    if code == "not_a_directory" or "not a directory" in text:
        if writing:
            raise NotADirectoryError(errno.ENOTDIR, "Not a directory", file) from error
        raise FileNotFoundError(errno.ENOENT, "No such file or directory", file) from error
    if code == "path_not_found" or (error.status == 404 and "no such file" in text):
        raise FileNotFoundError(errno.ENOENT, "No such file or directory", file) from error


def _raise_for_cat(stderr: str, file: str, user: str) -> None:
    """Raise the error a ``cat``/``head`` run as ``user`` reported, if it reported one."""
    text = stderr.lower()
    if _CANNOT_RUN_AS in stderr:
        raise SandboxUserUnsupportedError(stderr.strip())
    if "does not exist" in text and user.split(":")[0].lower() in text:
        raise SandboxUserUnsupportedError(f"No user {user!r} in the Platinum sandbox: {stderr.strip()}")
    if "is a directory" in text:
        raise IsADirectoryError(errno.EISDIR, "Is a directory", file)
    if "permission denied" in text:
        raise PermissionError(errno.EACCES, "Permission denied", file)
    if "not a directory" in text or "no such file" in text:
        raise FileNotFoundError(errno.ENOENT, "No such file or directory", file)


def _is_exec_permission_error(stderr: str, returncode: int) -> bool:
    """The command could not be executed (``/etc/passwd`` as a program), as the
    script's shell, ``setsid``, ``runuser`` or ``setpriv`` reports it."""
    text = stderr.strip().lower()
    if "permission denied" not in text:
        return False
    return (returncode == 126 and text.startswith(_EXEC_NAME + ":")) or any(
        text.startswith(tool) for tool in ("setsid: failed to execute", "runuser: failed to execute",
                                           "setpriv: failed to execute", "setpriv: cannot execute"))


class _Run(NamedTuple):
    stdout: str
    stderr: str
    returncode: int


# ── the environment ──────────────────────────────────────────────────────────


def _new_client(api_url: Optional[str] = None) -> AsyncPlatinum:
    """A client from ``PT_TOKEN``/``PT_API_URL`` (one per sample: it lives in the sample's event loop)."""
    return AsyncPlatinum(api_url=api_url)



@sandboxenv(name="platinum")
class PlatinumSandboxEnvironment(SandboxEnvironment):
    """One Platinum sandbox serving one Inspect sample."""

    def __init__(self, client: AsyncPlatinum, sandbox: AsyncSandbox, *, working_dir: str,
                 user: Optional[str], scratch: str = "/tmp", setsid: Optional[str] = None) -> None:
        super().__init__()
        self._client = client
        self._sandbox = sandbox
        self._working_dir = working_dir
        self._user = user
        # Root-only (0700): where stdin, env, output and read-back files wait, so no other user reads them.
        self._scratch = scratch
        # Runs each command in a session of its own; None on an image without it (see _EXEC_SCRIPT).
        self._setsid = setsid

    @property
    def sandbox(self) -> AsyncSandbox:
        """The Platinum handle, for what Inspect has no verb for (snapshots, exposed ports, metrics)."""
        return self._sandbox

    # ── lifecycle ────────────────────────────────────────────────────────────

    @classmethod
    def config_files(cls) -> List[str]:
        return ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml", "Dockerfile"]

    @classmethod
    def is_docker_compatible(cls) -> bool:
        return True

    @classmethod
    def config_deserialize(cls, config: Dict[str, Any]) -> BaseModel:
        return PlatinumSandboxEnvironmentConfig(**config)

    @classmethod
    async def task_init(cls, task_name: str, config: Optional[SandboxEnvironmentConfigType]) -> None:
        _running.set([])
        _run_id.set(uuid.uuid4().hex)
        _resolve_config(config)  # a config this provider cannot serve fails the task before any sample starts

    @classmethod
    async def sample_init(
        cls, task_name: str, config: Optional[SandboxEnvironmentConfigType], metadata: Dict[str, str]
    ) -> Dict[str, SandboxEnvironment]:
        spec = _resolve_config(config)
        client = _new_client()
        try:
            sandbox = await cls._create(client, spec, task_name, metadata)
            try:
                working_dir, scratch, setsid = await cls._prepare(sandbox, spec)
            except BaseException:
                with anyio.CancelScope(shield=True):
                    await _delete_quietly(client, sandbox.id)
                raise
        except BaseException:
            with anyio.CancelScope(shield=True):
                await client.aclose()
            raise
        _running_list().append((sandbox.id, client.api_url))
        logger.info("Platinum sandbox %s created for task %s", sandbox.id, task_name)
        return {"default": cls(client, sandbox, working_dir=working_dir, user=spec.user, scratch=scratch,
                               setsid=setsid)}

    @staticmethod
    async def _create(client: AsyncPlatinum, spec: _Spec, task_name: str, metadata: Dict[str, str]) -> AsyncSandbox:
        tags = {**spec.create.get("metadata", {}), "created_by": _CREATED_BY, "inspect_owner": _owner(),
                "inspect_run_id": _current_run_id(), "inspect_task": task_name[:200]}
        options = {**spec.create, "metadata": tags}
        try:
            return await client.sandboxes.create(
                name=_sandbox_name(task_name, metadata),
                wait_for_running=True,
                wait_timeout_ms=_CREATE_BUILD_WAIT_MS if spec.builds_image else _CREATE_WAIT_MS,
                **options,
            )
        except PlatinumError as e:
            # A wait that failed after the create succeeded still made a sandbox,
            # and its record is the error body. Do not leave it running.
            orphan = e.body.get("id") if isinstance(e.body, dict) else None
            if isinstance(orphan, str) and orphan.startswith("sbx_"):
                with anyio.CancelScope(shield=True):
                    await _delete_quietly(client, orphan)
            raise

    @staticmethod
    async def _prepare(sandbox: AsyncSandbox, spec: _Spec) -> Tuple[str, str, Optional[str]]:
        """The sample's working directory (the configured one, created, else where exec
        starts), its root-only scratch directory, and setsid's path in the image."""
        scratch = f"/tmp/.inspect-{uuid.uuid4().hex[:16]}"
        argv = ["/bin/sh", "-c", _PREPARE_SCRIPT, "inspect-prepare", scratch, spec.working_dir or ""]
        result = await _exec_once(sandbox, argv, 30)
        lines = result.stdout.splitlines()
        if result.returncode != 0 or not lines or not lines[0].startswith("/"):
            raise RuntimeError(f"Preparing the Platinum sandbox {sandbox.id} failed: {result.stderr or result.stdout}")
        setsid = lines[1] if len(lines) > 1 and lines[1].startswith("/") else None
        return lines[0], scratch, setsid

    @classmethod
    async def sample_cleanup(
        cls,
        task_name: str,
        config: Optional[SandboxEnvironmentConfigType],
        environments: Dict[str, SandboxEnvironment],
        interrupted: bool,
    ) -> None:
        for env in environments.values():
            if not isinstance(env, PlatinumSandboxEnvironment):
                continue
            # Inspect also calls this "interrupted" for a sample whose setup failed, so delete then too,
            # shielded and bounded; what is left, task_cleanup deletes.
            with anyio.CancelScope(shield=True):
                with anyio.move_on_after(_CLEANUP_DELETE_S):
                    try:
                        await env._sandbox.delete()
                    except NotFoundError:
                        pass
                    except Exception as e:
                        logger.warning("Platinum sandbox %s: delete failed (task cleanup retries): %s",
                                       env._sandbox.id, e)
                    else:
                        running = _running_list()
                        running[:] = [r for r in running if r[0] != env._sandbox.id]
                await env._client.aclose()

    @classmethod
    async def task_cleanup(
        cls, task_name: str, config: Optional[SandboxEnvironmentConfigType], cleanup: bool
    ) -> None:
        if not cleanup:
            return
        running = _running_list()
        left = list(running)
        running.clear()
        by_api: Dict[Optional[str], List[str]] = {}
        for sandbox_id, api_url in left:
            by_api.setdefault(api_url, []).append(sandbox_id)
        by_api.setdefault(None, [])
        try:
            run_id = _run_id.get()
        except LookupError:
            run_id = None
        for api_url, ids in by_api.items():
            async with _new_client(api_url) as client:
                for sandbox_id in ids:
                    await _delete_quietly(client, sandbox_id)
                if api_url is None and run_id is not None:
                    # A create whose answer never came (cancelled, timed out) still made a sandbox,
                    # and only its tag says so.
                    try:
                        async for row in client.sandboxes.iter():
                            meta = row.get("metadata")
                            if (isinstance(meta, dict) and meta.get("inspect_run_id") == run_id
                                    and row.get("state") != "deleted" and row.get("id") not in ids):
                                await _delete_quietly(client, str(row["id"]))
                    except PlatinumError as e:
                        logger.warning("Platinum: listing this run's sandboxes for cleanup failed: %s", e)

    @classmethod
    async def cli_cleanup(cls, id: Optional[str]) -> None:
        """``inspect sandbox cleanup platinum [id]``: delete that sandbox, or every
        sandbox this provider made for this user on this machine (as Docker's
        cleanup touches only local containers)."""
        async with _new_client() as client:
            if id is not None:
                await client.sandboxes.delete(id)
                print(f"Deleted Platinum sandbox {id}")
                return
            ids = []
            owner = _owner()
            async for row in client.sandboxes.iter():
                meta = row.get("metadata")
                if (isinstance(meta, dict) and meta.get("created_by") == _CREATED_BY
                        and meta.get("inspect_owner") == owner and row.get("state") != "deleted"):
                    ids.append(str(row["id"]))
            for sandbox_id in ids:
                await _delete_quietly(client, sandbox_id)
            print(f"Deleted {len(ids)} Platinum sandbox(es) Inspect made here")

    # ── exec ─────────────────────────────────────────────────────────────────

    async def exec(
        self,
        cmd: List[str],
        input: Union[str, bytes, None] = None,
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        user: Optional[str] = None,
        timeout: Optional[int] = None,
        timeout_retry: bool = True,
        concurrency: bool = True,
    ) -> ExecResult[str]:
        if not cmd:
            raise ValueError("exec needs a command")
        if user == "":
            raise SandboxUserUnsupportedError("The user must not be empty")
        bad = [k for k in (env or {}) if not _ENV_NAME_RE.match(k)]
        if bad:
            raise ValueError(f"Environment variable names must be shell identifiers: {bad}")
        run = await self._run(
            list(cmd),
            input=input.encode("utf-8") if isinstance(input, str) else input,
            cwd=self._path(cwd) if cwd is not None else self._working_dir,
            env=env or {},
            user=self._as_user(user),
            timeout=timeout if timeout else None,
        )
        if run.returncode == _EXEC_FAILED and _CANNOT_RUN_AS in run.stderr:
            raise SandboxUserUnsupportedError(run.stderr.strip())
        if _is_exec_permission_error(run.stderr, run.returncode):
            raise PermissionError(errno.EACCES, f"Permission denied: {run.stderr.strip()}", cmd[0])
        limit = SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE
        for stream in (run.stdout, run.stderr):
            if len(stream.encode("utf-8")) > limit:
                raise OutputLimitExceededError(
                    limit_str=SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE_STR,
                    truncated_output=stream[-limit:],
                )
        return ExecResult(success=run.returncode == 0, returncode=run.returncode, stdout=run.stdout,
                          stderr=run.stderr)

    def _as_user(self, user: Optional[str]) -> Optional[str]:
        """The user to switch to, or None to stay root (Platinum runs commands as root)."""
        if user is None:
            return self._user
        return None if user == "root" else user

    def _path(self, file: str) -> str:
        # Normalized, as the kernel resolves it: the filesystem API refuses `..` segments.
        return posixpath.normpath(file if posixpath.isabs(file) else posixpath.join(self._working_dir, file))

    async def _run(
        self,
        cmd: List[str],
        *,
        input: Optional[bytes],
        cwd: str,
        env: Dict[str, str],
        user: Optional[str],
        timeout: Optional[int],
        stdout_file: Optional[str] = None,
    ) -> _Run:
        tag = uuid.uuid4().hex
        stdin_file = f"{self._scratch}/stdin-{tag}" if input is not None else None
        env_file = f"{self._scratch}/env-{tag}" if env else None
        pid_file = f"{self._scratch}/pid-{tag}"
        staged = [f for f in (stdin_file, env_file) if f is not None]
        try:
            if stdin_file is not None and input is not None:
                await self._write_root(stdin_file, input, stdin_file)
            if env_file is not None:
                lines = "".join(f"export {k}={shlex.quote(v)}\n" for k, v in env.items())
                await self._write_root(env_file, lines.encode("utf-8"), env_file)
            # With setsid the script enforces the timeout on the command's own session, and Platinum's
            # deadline is a backstop behind it; without, Platinum's deadline is the timeout.
            watched = timeout is not None and self._setsid is not None
            deadline = timeout + _DEADLINE_GRACE_S if watched and timeout is not None else timeout
            args = [cwd, stdin_file or "", stdout_file or "", "", user or "", env_file or "",
                    str(timeout) if watched else "", pid_file, self._setsid or "", *cmd]
            started = time.monotonic()
            if deadline is not None and deadline <= _EXEC_MAX_S:
                run = await self._run_once(["/bin/sh", "-c", _EXEC_SCRIPT, _EXEC_NAME, *args], deadline, timeout,
                                           pid_file)
            else:
                run = await self._run_managed(args, deadline, timeout, pid_file)
            # Docker's rule: an exit the watcher's TERM or KILL explains, once the timeout has passed, is a timeout.
            if (watched and timeout is not None and run.returncode in (124, 137, 143)
                    and time.monotonic() - started >= timeout):
                raise SandboxTimeoutError(f"Command timed out after {timeout} seconds",
                                          truncated_output=(run.stdout + run.stderr) or None, reason="command")
            return run
        except BaseException:
            # The script removes what it read once it is read; it may not have run.
            with anyio.CancelScope(shield=True):
                await self._remove_quietly(*staged)
            raise

    async def _run_once(self, argv: List[str], deadline: int, timeout: Optional[int], pid_file: str) -> _Run:
        try:
            result = await _exec_once(self._sandbox, argv, deadline)
        except PlatinumTimeoutError as e:
            raise SandboxTimeoutError(f"No answer from the Platinum sandbox within {deadline} seconds",
                                      reason="no_response") from e
        except PlatinumError as e:
            raise _unavailable(e, self._sandbox.id) from e
        except BaseException:
            # The caller gave up: stop the command, which runs apart from the call.
            with anyio.CancelScope(shield=True):
                await self._kill_session(pid_file)
            raise
        if result.timed_out:
            await self._kill_session(pid_file)
            partial = result.stdout + result.stderr
            raise SandboxTimeoutError(f"Command timed out after {timeout or deadline} seconds",
                                      truncated_output=partial or None, reason="command")
        return _Run(result.stdout, result.stderr, result.returncode)

    async def _run_managed(self, args: List[str], deadline: Optional[int], timeout: Optional[int],
                           pid_file: str) -> _Run:
        """A managed process for a timeout past one exec request (or none).
        Its output goes to files in the guest, so none of it is lost to the
        process's output ring, and is read back after it exits."""
        stem = f"{self._scratch}/exec-{uuid.uuid4().hex}"
        out, err = args[2] or f"{stem}.out", f"{stem}.err"
        argv = ["/bin/sh", "-c", _EXEC_SCRIPT, _EXEC_NAME, args[0], args[1], out, err, *args[4:]]
        own_out = not args[2]
        try:
            try:
                process = await self._sandbox.process.start(argv, timeout_ms=deadline * 1000 if deadline else None)
            except PlatinumError as e:
                raise _unavailable(e, self._sandbox.id) from e
            try:
                wait_ms = (deadline + 60) * 1000 if deadline else 10 * 365 * 24 * 3600 * 1000
                process = await process.wait(timeout_ms=wait_ms)
            except BaseException:
                # The caller gave up: stop the script and the command, which runs apart from it.
                with anyio.CancelScope(shield=True):
                    try:
                        await process.kill()
                    except Exception as e:
                        logger.debug("Platinum sandbox %s: kill failed: %s", self._sandbox.id, e)
                    await self._kill_session(pid_file)
                raise
            stdout = await self._read_output(out) if own_out else ""
            stderr = await self._read_output(err)
        finally:
            with anyio.CancelScope(shield=True):
                await self._remove_quietly(*([out, err] if own_out else [err]))
        if process.timed_out:
            await self._kill_session(pid_file)
            raise SandboxTimeoutError(f"Command timed out after {timeout or deadline} seconds",
                                      truncated_output=(stdout + stderr) or None, reason="command")
        returncode = process.exit_code if process.exit_code is not None else -1
        return _Run(stdout, stderr, returncode)

    async def _kill_session(self, pid_file: str) -> None:
        """KILL the process group of a command whose call is over (best effort)."""
        if self._setsid is None:
            return
        try:
            await _exec_once(self._sandbox, ["/bin/sh", "-c", _KILL_SESSION_SCRIPT, "inspect-kill", pid_file], 10)
        except Exception as e:
            logger.debug("Platinum sandbox %s: stopping a command failed: %s", self._sandbox.id, e)

    async def _read_output(self, path: str) -> str:
        """An output file of a managed process, within Inspect's per-stream limit."""
        try:
            data = await self._read_upto(path, SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE, path)
        except FileNotFoundError:
            return ""
        if data is None:
            raise OutputLimitExceededError(limit_str=SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE_STR,
                                           truncated_output=None)
        return data.decode("utf-8", errors="replace")

    async def _remove_quietly(self, *paths: str) -> None:
        if not paths:
            return
        try:
            await _exec_once(self._sandbox, ["/bin/rm", "-f", "--", *paths], 30)
        except Exception as e:
            logger.debug("Platinum sandbox %s: removing %s failed: %s", self._sandbox.id, paths, e)

    # ── files ────────────────────────────────────────────────────────────────

    async def write_file(self, file: str, contents: Union[str, bytes], *, user: Optional[str] = None) -> None:
        if user == "":
            raise SandboxUserUnsupportedError("The file user must not be empty")
        path = self._path(file)
        data = contents.encode("utf-8") if isinstance(contents, str) else bytes(contents)
        as_user = self._as_user(user)
        if as_user is None:
            await self._write_root(path, data, file)
            return
        run = await self._run(["/bin/sh", "-c", _WRITE_AS_USER, "inspect-write", path], input=data, cwd="/", env={},
                              user=as_user, timeout=_FILE_AS_USER_TIMEOUT_S)
        if run.returncode != 0:
            _raise_for_cat(run.stderr, file, as_user)
            raise RuntimeError(f"Writing {file} as {as_user} failed: {run.stderr.strip() or run.returncode}")

    async def _write_root(self, path: str, data: bytes, file: str) -> None:
        try:
            await self._sandbox.files.write(path, data, timeout=_FILE_TIMEOUT_S)
        except PlatinumError as e:
            _raise_for_file_error(e, file, writing=True)
            raise

    @overload
    async def read_file(self, file: str, text: Literal[True] = True, *, user: Optional[str] = None) -> str: ...

    @overload
    async def read_file(self, file: str, text: Literal[False], *, user: Optional[str] = None) -> bytes: ...

    async def read_file(self, file: str, text: bool = True, *, user: Optional[str] = None) -> Union[str, bytes]:
        if user == "":
            raise SandboxUserUnsupportedError("The file user must not be empty")
        if posixpath.basename(file.rstrip("/")) in (".", ".."):
            raise IsADirectoryError(errno.EISDIR, "Is a directory", file)
        path = self._path(file)
        limit = SandboxEnvironmentLimits.MAX_READ_FILE_SIZE
        as_user = self._as_user(user)
        if as_user is None:
            data = await self._read_upto(path, limit, file)
        else:
            data = await self._read_as_user(path, file, as_user, limit)
        if data is None:
            # The potentially large, and potentially binary, content is not included.
            raise OutputLimitExceededError(limit_str=SandboxEnvironmentLimits.MAX_READ_FILE_SIZE_STR,
                                           truncated_output=None)
        return data.decode("utf-8") if text else data

    async def _read_as_user(self, path: str, file: str, user: str, limit: int) -> Optional[bytes]:
        """``cat`` the file as ``user`` into a file root opened, then read that."""
        copy = f"{self._scratch}/read-{uuid.uuid4().hex}"
        try:
            run = await self._run(["/bin/sh", "-c", _READ_AS_USER, "inspect-read", path, str(limit + 1)], input=None,
                                  cwd="/", env={}, user=user, timeout=_FILE_AS_USER_TIMEOUT_S, stdout_file=copy)
            if run.returncode != 0:
                _raise_for_cat(run.stderr, file, user)
                raise RuntimeError(f"Reading {file} as {user} failed: {run.stderr.strip() or run.returncode}")
            return await self._read_upto(copy, limit, file)
        finally:
            with anyio.CancelScope(shield=True):
                await self._remove_quietly(copy)

    async def _read_upto(self, path: str, limit: int, file: str) -> Optional[bytes]:
        """The file's bytes in ranged reads, or None once it is over ``limit``
        (by its size, before reading the rest)."""
        sid = _resource_id_segment(self._sandbox.id, "sandbox id")
        out = bytearray()
        while True:
            want = min(limit + 1 - len(out), _RANGE_READ_BYTES)
            try:
                response = await self._sandbox._c.request(
                    "GET", f"/v1/sandboxes/{sid}/files",
                    query={"path": path, "offset": len(out), "limit": want},
                    raw_response=True, timeout=_FILE_TIMEOUT_S,
                )
            except PlatinumError as e:
                _raise_for_file_error(e, file, writing=False)
                raise
            chunk = bytes(response.content)
            out.extend(chunk)
            total = response.headers.get("x-total-bytes")
            if len(out) > limit or (total is not None and total.isdigit() and int(total) > limit):
                return None
            if response.headers.get("x-pt-eof") == "true" or len(chunk) < want or not chunk:
                return bytes(out)

    # ── misc ─────────────────────────────────────────────────────────────────

    async def connection(self, *, user: Optional[str] = None) -> SandboxConnection:
        return SandboxConnection(type="platinum", command=f"pt sandbox ssh {self._sandbox.id}",
                                 container=self._sandbox.id)

    def default_polling_interval(self) -> float:
        return 0.5


class _ExecOnce(NamedTuple):
    stdout: str
    stderr: str
    returncode: int
    timed_out: bool


async def _exec_once(sandbox: AsyncSandbox, argv: List[str], timeout_s: int) -> _ExecOnce:
    """One ``POST /exec``: the guest kills the command at ``timeout_s``."""
    sid = _resource_id_segment(sandbox.id, "sandbox id")
    try:
        response = await sandbox._c.request(
            "POST", f"/v1/sandboxes/{sid}/exec",
            json={"cmd": argv, "timeout_ms": int(timeout_s * 1000)},
            timeout=timeout_s + _EXEC_HTTP_GRACE_S,
        )
    except PlatinumError as e:
        if e.status == 413 and e.code == "output_too_large":
            raise OutputLimitExceededError(limit_str=SandboxEnvironmentLimits.MAX_EXEC_OUTPUT_SIZE_STR,
                                           truncated_output=None) from e
        raise
    result = response.get("result") if isinstance(response, dict) else None
    if not isinstance(result, dict):
        raise PlatinumError(0, response, "malformed exec response", "malformed_exec_response")
    raw_stdout, raw_stderr = result.get("stdout"), result.get("stderr")
    stdout: str = raw_stdout if isinstance(raw_stdout, str) else ""
    stderr: str = raw_stderr if isinstance(raw_stderr, str) else ""
    if result.get("timed_out") is True:
        return _ExecOnce(stdout, stderr, -1, True)
    exit_code = result.get("exit_code")
    if result.get("ok") is False and not isinstance(exit_code, int):
        raise SandboxUnavailableError(f"The Platinum sandbox {sandbox.id} could not run the command: {result.get('error')}")
    if result.get("ok") is False and isinstance(result.get("error"), str) and not stderr:
        raise SandboxUnavailableError(f"The Platinum sandbox {sandbox.id} could not start the command: {result['error']}")
    return _ExecOnce(stdout, stderr, exit_code if isinstance(exit_code, int) else 0, False)


def _unavailable(error: PlatinumError, sandbox_id: str) -> Exception:
    if error.code in ("sandbox_not_running", "sandbox_not_found") or error.status in (404, 409):
        return SandboxUnavailableError(f"The Platinum sandbox {sandbox_id} cannot run commands: {error}")
    return error


async def _delete_quietly(client: AsyncPlatinum, sandbox_id: str) -> None:
    try:
        await client.sandboxes.delete(sandbox_id)
    except NotFoundError:
        pass
    except Exception as e:
        logger.warning("Platinum sandbox %s: delete failed: %s", sandbox_id, e)
