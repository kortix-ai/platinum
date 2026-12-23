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
user unless ``user`` is given. A timeout up to 80 s is one ``POST /exec``; a
longer one, or none, runs as a managed process whose output goes to files in
the guest and is read back. The deadline is enforced in the guest, which kills
the command's process group. ``read_file``/``write_file`` use the filesystem API
as root, and run ``cat`` as the user when the user is another one, so the
user's permissions decide.
"""

from __future__ import annotations

import errno
import hashlib
import logging
import math
import posixpath
import re
import shlex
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

# The longest timeout one POST /exec serves; beyond it, a managed process.
_EXEC_MAX_S = 80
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
_NAME_MAX = 63

# Every command runs under this script, as root. Inspect asks a provider to
# launch what it inserts ahead of the command by absolute path, so nothing here
# comes from the image's PATH: the shell is /bin/sh, the user switch
# /usr/sbin/runuser, the rest are shell builtins. $1 is the working directory,
# $2 a file to read stdin from ("" for /dev/null, removed as soon as it is open),
# $3 and $4 files for stdout and stderr ("" keeps the call's own), $5 the user
# ("" stays root), then NAME=VALUE pairs up to "--", then the command. The
# command runs in a child the shell waits for, so a signal death reads 128+N,
# as in Docker. The shell's own report of that death ("Terminated") goes to its
# stderr, which is /dev/null by then; the child has the real one.
_EXEC_SCRIPT = """\
if [ -n "$2" ]; then exec <"$2" || exit 125; /bin/rm -f -- "$2"; else exec </dev/null; fi
if [ -n "$3" ]; then exec >"$3" || exit 125; fi
if [ -n "$4" ]; then exec 2>"$4" || exit 125; fi
cd -- "$1" || exit 125
user=$5
shift 5
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do export "$1" || exit 125; shift; done
shift
if [ -n "$user" ]; then
  if [ -x /usr/sbin/runuser ]; then set -- /usr/sbin/runuser -u "$user" -- "$@"
  elif [ -x /sbin/runuser ]; then set -- /sbin/runuser -u "$user" -- "$@"
  else echo "inspect-exec: cannot run as $user: the image has no runuser (util-linux)" >&2; exit 125
  fi
fi
exec 9>&2 2>/dev/null
( exec "$@" 2>&9 9>&- )
exit $?
"""
_EXEC_NAME = "inspect-exec"
_EXEC_FAILED = 125  # the script itself failed (a redirect, the working directory)
_NO_RUNUSER = "the image has no runuser"
# A fixed PATH for the helper scripts that run as another user.
_SYSTEM_PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# $1 the scratch directory (root only), $2 the working directory to create ("" for where exec starts).
_PREPARE_SCRIPT = (
    '/bin/mkdir -m 700 -- "$1" || exit 1; '
    'if [ -n "$2" ]; then /bin/mkdir -p -- "$2" && echo "$2"; else pwd; fi'
)
_WRITE_AS_USER = _SYSTEM_PATH + '; d=$(dirname -- "$1") && mkdir -p -- "$d" && cat > "$1"'
_READ_AS_USER = _SYSTEM_PATH + '; exec cat -- "$1"'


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
_VAR_RE = re.compile(r"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))")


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
    def replace(match: "re.Match[str]") -> str:
        name = match.group(1) or match.group(3)
        default = match.group(2)
        if name in variables:
            return variables[name]
        return default if default is not None else match.group(0)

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
    global_args: Dict[str, str] = {}
    stage_args: Dict[str, str] = {}
    env: Dict[str, str] = {}
    template: Optional[Template] = None
    user: Optional[str] = None
    workdir = "/"
    workdir_set = False
    for instruction, arguments in _dockerfile_instructions(dockerfile.read_text()):
        if instruction == "ARG":
            for key, default in _key_values(arguments):
                if template is None:
                    global_args[key] = build_args.get(key, _substitute(default, global_args))
                else:
                    value = build_args.get(key, _substitute(default, {**stage_args, **env}) if default else
                                           global_args.get(key, ""))
                    stage_args[key] = value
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
            for key, value in _key_values(arguments):
                env[key] = _substitute(value, variables)
                variables[key] = env[key]
                template.env(key, env[key])
        elif instruction == "WORKDIR":
            workdir = posixpath.normpath(posixpath.join(workdir, _substitute(arguments, variables).strip()))
            workdir_set = True
            template.workdir(workdir)
        elif instruction == "USER":
            user = _substitute(arguments, variables).strip().split(":", 1)[0]
            template.user(user)
        elif instruction in ("COPY", "ADD"):
            _copy_into(template, instruction, _substitute(arguments, variables), context, workdir, dockerfile)
        else:
            raise ValueError(f"{dockerfile}: {instruction} is not supported by the Platinum sandbox")
    if template is None:
        raise ValueError(f"{dockerfile}: no FROM")
    return template, (None if user in (None, "root", "0") else user), (workdir if workdir_set else None)


_ARCHIVE_SUFFIXES = (".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz")


def _copy_into(template: Template, instruction: str, arguments: str, context: Path, workdir: str,
               dockerfile: Path) -> None:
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
    copied: List[str] = []
    for source in sources:
        if "://" in source:
            raise ValueError(f"{dockerfile}: {instruction} from a URL is not supported")
        if instruction == "ADD" and source.endswith(_ARCHIVE_SUFFIXES):
            raise ValueError(f"{dockerfile}: ADD of an archive (extracted by Docker) is not supported; use RUN tar")
        matches = sorted(root.glob(source)) if any(c in source for c in "*?[") else [root / source]
        if any(c in source for c in "*?[") and len(matches) > 1:
            into_directory = True
        for match in matches:
            resolved = match.resolve()
            if resolved != root and root not in resolved.parents:
                raise ValueError(f"{dockerfile}: {source} is outside the build context")
            if not resolved.exists():
                raise FileNotFoundError(f"{dockerfile}: {instruction} source not found: {resolved}")
            if resolved.is_dir():  # as in Docker, the directory's contents, not the directory
                for file in sorted(p for p in resolved.rglob("*") if p.is_file()):
                    target = posixpath.join(destination, file.relative_to(resolved).as_posix())
                    _copy_file(template, file, target, chmod, dockerfile)
                    copied.append(target)
            elif into_directory:
                target = posixpath.join(destination, resolved.name)
                _copy_file(template, resolved, target, chmod, dockerfile)
                copied.append(target)
            else:
                # Staged at a path named by the destination (template steps are a cache key), then
                # moved into the destination if the image has a directory there, else onto it.
                staged_dir = "/tmp/.pt-copy-" + hashlib.sha256(destination.encode()).hexdigest()[:12]
                staged = posixpath.join(staged_dir, resolved.name)
                _copy_file(template, resolved, staged, chmod, dockerfile)
                dest, staged_q = shlex.quote(destination), shlex.quote(staged)
                template.run_cmd(
                    f"if [ -d {dest} ]; then mv {staged_q} {dest}/; "
                    f'else mkdir -p "$(dirname {dest})" && mv {staged_q} {dest}; fi && rmdir {shlex.quote(staged_dir)}'
                )
                copied.append(destination)
    if chown and copied:
        template.run_cmd("chown " + shlex.quote(chown) + " -- " + " ".join(shlex.quote(p) for p in copied))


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
    if code == "sandbox_not_running":
        raise SandboxUnavailableError(f"The Platinum sandbox is not running: {error}") from error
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
    """Raise the error a ``cat`` run as ``user`` reported, if it reported one."""
    text = stderr.lower()
    if _NO_RUNUSER in text:
        raise SandboxUserUnsupportedError(stderr.strip())
    if "does not exist" in text and user.lower() in text:
        raise SandboxUserUnsupportedError(f"No user {user!r} in the Platinum sandbox: {stderr.strip()}")
    if "is a directory" in text:
        raise IsADirectoryError(errno.EISDIR, "Is a directory", file)
    if "permission denied" in text:
        raise PermissionError(errno.EACCES, "Permission denied", file)
    if "not a directory" in text or "no such file" in text:
        raise FileNotFoundError(errno.ENOENT, "No such file or directory", file)


def _is_exec_permission_error(stderr: str, returncode: int) -> bool:
    """The command could not be executed (``/etc/passwd`` as a program), as the
    script's shell or ``runuser`` reports it."""
    text = stderr.strip().lower()
    if "permission denied" not in text:
        return False
    return (returncode == 126 and text.startswith(_EXEC_NAME + ":")) or (
        text.startswith("runuser: failed to execute")
    )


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
                 user: Optional[str], scratch: str = "/tmp") -> None:
        super().__init__()
        self._client = client
        self._sandbox = sandbox
        self._working_dir = working_dir
        self._user = user
        # Root-only (0700): where stdin, output and read-back files wait, so no other user reads them.
        self._scratch = scratch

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
                working_dir, scratch = await cls._prepare(sandbox, spec)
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
        return {"default": cls(client, sandbox, working_dir=working_dir, user=spec.user, scratch=scratch)}

    @staticmethod
    async def _create(client: AsyncPlatinum, spec: _Spec, task_name: str, metadata: Dict[str, str]) -> AsyncSandbox:
        tags = {**spec.create.get("metadata", {}), "created_by": _CREATED_BY,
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
    async def _prepare(sandbox: AsyncSandbox, spec: _Spec) -> Tuple[str, str]:
        """The sample's working directory (the configured one, created, else where exec
        starts) and its root-only scratch directory."""
        scratch = f"/tmp/.inspect-{uuid.uuid4().hex[:16]}"
        argv = ["/bin/sh", "-c", _PREPARE_SCRIPT, "inspect-prepare", scratch, spec.working_dir or ""]
        result = await _exec_once(sandbox, argv, 30)
        working_dir = result.stdout.strip()
        if result.returncode != 0 or not working_dir.startswith("/"):
            raise RuntimeError(f"Preparing the Platinum sandbox {sandbox.id} failed: {result.stderr or result.stdout}")
        return working_dir, scratch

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
            # An interrupted sample may be cancelled again mid-delete: task_cleanup deletes what is left.
            if not interrupted:
                try:
                    await env._sandbox.delete()
                except NotFoundError:
                    pass
                except Exception as e:
                    logger.warning("Platinum sandbox %s: delete failed (task cleanup retries): %s", env._sandbox.id, e)
                else:
                    running = _running_list()
                    running[:] = [r for r in running if r[0] != env._sandbox.id]
            with anyio.CancelScope(shield=True):
                await env._client.aclose()

    @classmethod
    async def task_cleanup(
        cls, task_name: str, config: Optional[SandboxEnvironmentConfigType], cleanup: bool
    ) -> None:
        running = _running_list()
        if not cleanup or not running:
            return
        left = list(running)
        running.clear()
        by_api: Dict[Optional[str], List[str]] = {}
        for sandbox_id, api_url in left:
            by_api.setdefault(api_url, []).append(sandbox_id)
        for api_url, ids in by_api.items():
            async with _new_client(api_url) as client:
                for sandbox_id in ids:
                    await _delete_quietly(client, sandbox_id)

    @classmethod
    async def cli_cleanup(cls, id: Optional[str]) -> None:
        """``inspect sandbox cleanup platinum [id]``: delete that sandbox, or every
        sandbox this provider made (its metadata says ``created_by: inspect-ai``)."""
        async with _new_client() as client:
            if id is not None:
                await client.sandboxes.delete(id)
                print(f"Deleted Platinum sandbox {id}")
                return
            ids = []
            async for row in client.sandboxes.iter():
                meta = row.get("metadata")
                if isinstance(meta, dict) and meta.get("created_by") == _CREATED_BY and row.get("state") != "deleted":
                    ids.append(str(row["id"]))
            for sandbox_id in ids:
                await _delete_quietly(client, sandbox_id)
            print(f"Deleted {len(ids)} Platinum sandbox(es) made by Inspect")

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
        run = await self._run(
            list(cmd),
            input=input.encode("utf-8") if isinstance(input, str) else input,
            cwd=self._path(cwd) if cwd is not None else self._working_dir,
            env=env or {},
            user=self._as_user(user),
            timeout=timeout if timeout else None,
        )
        if _NO_RUNUSER in run.stderr and run.returncode == _EXEC_FAILED:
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
        return file if posixpath.isabs(file) else posixpath.join(self._working_dir, file)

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
        stdin_file: Optional[str] = None
        if input is not None:
            stdin_file = f"{self._scratch}/stdin-{uuid.uuid4().hex}"
            await self._write_root(stdin_file, input, stdin_file)
        pairs = [f"{k}={v}" for k, v in env.items()]
        try:
            if timeout is not None and timeout <= _EXEC_MAX_S:
                argv = ["/bin/sh", "-c", _EXEC_SCRIPT, _EXEC_NAME, cwd, stdin_file or "", stdout_file or "", "",
                        user or "", *pairs, "--", *cmd]
                return await self._run_once(argv, timeout)
            return await self._run_managed(cwd, stdin_file, stdout_file, user, pairs, cmd, timeout)
        except BaseException:
            if stdin_file is not None:  # the script removes it once it is open; it may not have run
                with anyio.CancelScope(shield=True):
                    await self._remove_quietly(stdin_file)
            raise

    async def _run_once(self, argv: List[str], timeout: int) -> _Run:
        try:
            result = await _exec_once(self._sandbox, argv, timeout)
        except PlatinumTimeoutError as e:
            raise SandboxTimeoutError(f"No answer from the Platinum sandbox within {timeout} seconds",
                                      reason="no_response") from e
        except PlatinumError as e:
            raise _unavailable(e, self._sandbox.id) from e
        if result.timed_out:
            partial = result.stdout + result.stderr
            raise SandboxTimeoutError(f"Command timed out after {timeout} seconds", truncated_output=partial or None,
                                      reason="command")
        return _Run(result.stdout, result.stderr, result.returncode)

    async def _run_managed(self, cwd: str, stdin_file: Optional[str], stdout_file: Optional[str],
                           user: Optional[str], pairs: List[str], cmd: List[str], timeout: Optional[int]) -> _Run:
        """A managed process for a timeout past one exec request (or none).
        Its output goes to files in the guest, so none of it is lost to the
        process's output ring, and is read back after it exits."""
        stem = f"{self._scratch}/exec-{uuid.uuid4().hex}"
        out, err = stdout_file or f"{stem}.out", f"{stem}.err"
        argv = ["/bin/sh", "-c", _EXEC_SCRIPT, _EXEC_NAME, cwd, stdin_file or "", out, err, user or "", *pairs,
                "--", *cmd]
        try:
            try:
                process = await self._sandbox.process.start(argv, timeout_ms=int(timeout * 1000) if timeout else None)
            except PlatinumError as e:
                raise _unavailable(e, self._sandbox.id) from e
            try:
                wait_ms = int((timeout + 60) * 1000) if timeout else 10 * 365 * 24 * 3600 * 1000
                process = await process.wait(timeout_ms=wait_ms)
            except BaseException:
                with anyio.CancelScope(shield=True):
                    try:
                        await process.kill()
                    except Exception as e:
                        logger.debug("Platinum sandbox %s: kill failed: %s", self._sandbox.id, e)
                raise
            stdout = "" if stdout_file else await self._read_output(out)
            stderr = await self._read_output(err)
        finally:
            with anyio.CancelScope(shield=True):
                await self._remove_quietly(*([err] if stdout_file else [out, err]))
        if process.timed_out:
            raise SandboxTimeoutError(f"Command timed out after {timeout} seconds",
                                      truncated_output=(stdout + stderr) or None, reason="command")
        returncode = process.exit_code if process.exit_code is not None else -1
        return _Run(stdout, stderr, returncode)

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
                              user=as_user, timeout=_EXEC_MAX_S)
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
            run = await self._run(["/bin/sh", "-c", _READ_AS_USER, "inspect-read", path], input=None, cwd="/", env={},
                                  user=user, timeout=_EXEC_MAX_S, stdout_file=copy)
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
