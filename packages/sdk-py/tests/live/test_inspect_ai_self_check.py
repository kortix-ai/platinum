"""Inspect AI's sandbox provider self-check against a live Platinum sandbox.

``inspect_ai.util._sandbox.self_check`` is the conformance suite Inspect asks a
``SandboxEnvironment`` provider to pass; Inspect's own runner is
``tests/tools/test_sandbox_docker_and_local.py``. This module runs it the same
way: one sandbox per configuration, shared by all checks (each check cleans up
after itself), with known gaps marked per configuration.

Opt-in, like ``test_e2e.py``: it skips unless ``PT_E2E=1``, a key is set, and
the ``inspect-ai`` extra is installed::

    pip install -e ".[inspect-ai,test]"
    PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN_FILE=~/.config/pt-climb/dev.key \\
        pytest tests/live/test_inspect_ai_self_check.py

Two configurations, as Inspect runs Docker:

- ``root``: no config, so ``pt-base`` as root. Root writes read-only files and
  reads unreadable ones, so those checks are marked as Inspect marks them for
  ``docker-root``.
- ``nonroot``: ``pt-base`` with a ``nonroot`` user made at setup, working in its
  home, so the permission checks hold. Every check runs.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, NamedTuple, Optional

import pytest

pytestmark = [
    pytest.mark.skipif(not os.environ.get("PT_E2E"), reason="live — set PT_E2E=1 to run"),
    pytest.mark.anyio,
]

pytest.importorskip("inspect_ai")

import inspect_ai.util._sandbox.self_check as _self_check  # noqa: E402
from inspect_ai.util._sandbox.self_check import *  # noqa: E402, F401, F403

from platinum.inspect_ai import (  # noqa: E402
    PlatinumSandboxEnvironment,
    PlatinumSandboxEnvironmentConfig,
)

DEFAULT_API_URL = "https://api-dev.platinum.dev"
NONROOT = "nonroot"


@dataclass
class _Config:
    id: str
    config: Optional[PlatinumSandboxEnvironmentConfig]
    setup: list[list[str]] = field(default_factory=list)
    xfails: dict[str, str] = field(default_factory=dict)
    skips: dict[str, str] = field(default_factory=dict)


CONFIGS = [
    _Config(
        id="root",
        config=None,
        xfails={
            "test_write_text_file_without_permissions": "root can overwrite a read-only file",
            "test_write_binary_file_without_permissions": "root can overwrite a read-only file",
        },
        skips={"test_read_file_not_allowed": "root can read files without read bits"},
    ),
    _Config(
        id="nonroot",
        # The user exists once setup has made it; the sandbox is created as root.
        config=PlatinumSandboxEnvironmentConfig(user=NONROOT, working_dir=f"/home/{NONROOT}", cpu=1, ram_mb=1024),
        setup=[["useradd", "--create-home", "--shell", "/bin/bash", NONROOT],
               ["chown", f"{NONROOT}:{NONROOT}", f"/home/{NONROOT}"]],
    ),
]


@pytest.fixture(scope="module")
def anyio_backend() -> str:
    return "asyncio"


def _token() -> Optional[str]:
    path = os.environ.get("PT_TOKEN_FILE")
    if path:
        return Path(path).expanduser().read_text().strip() or None
    return os.environ.get("PT_TOKEN") or None


class _ConfigAndEnv(NamedTuple):
    cfg: _Config
    env: PlatinumSandboxEnvironment


@pytest.fixture(scope="module", params=CONFIGS, ids=[c.id for c in CONFIGS])
async def _config_and_env(request: Any, anyio_backend: str) -> AsyncIterator[_ConfigAndEnv]:
    token = _token()
    if token is None:
        pytest.skip("no Platinum key: set PT_TOKEN_FILE or PT_TOKEN")
    # AsyncPlatinum reads these; the key never reaches argv or a log.
    os.environ["PT_TOKEN"] = token
    os.environ.setdefault("PT_API_URL", DEFAULT_API_URL)
    cfg: _Config = request.param
    task_name = f"self-check-{cfg.id}"
    await PlatinumSandboxEnvironment.task_init(task_name, cfg.config)
    envs = await PlatinumSandboxEnvironment.sample_init(task_name, cfg.config, {})
    env = envs["default"]
    assert isinstance(env, PlatinumSandboxEnvironment)
    try:
        for argv in cfg.setup:
            result = await env.exec(argv, user="root", cwd="/")
            assert result.success, f"setup {argv} failed: {result.stderr}"
        yield _ConfigAndEnv(cfg, env)
    finally:
        await PlatinumSandboxEnvironment.sample_cleanup(task_name, cfg.config, envs, False)
        await PlatinumSandboxEnvironment.task_cleanup(task_name, cfg.config, True)


@pytest.fixture
def sandbox_env(request: Any, _config_and_env: _ConfigAndEnv) -> PlatinumSandboxEnvironment:
    skip_reason = _config_and_env.cfg.skips.get(request.node.originalname)
    if skip_reason is not None:
        pytest.skip(skip_reason)
    reason = _config_and_env.cfg.xfails.get(request.node.originalname)
    if reason is not None:
        request.node.add_marker(pytest.mark.xfail(reason=reason, strict=True))
    return _config_and_env.env


def test_self_check_is_complete() -> None:
    """Every check the installed Inspect ships is collected here."""
    assert len(_self_check.__all__) >= 40, _self_check.__all__
