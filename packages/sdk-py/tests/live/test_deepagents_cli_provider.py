"""The Deep Agents CLI provider (``dcode --sandbox platinum``) against a live Platinum sandbox.

Opt-in, like ``test_e2e.py``: it skips unless ``PT_E2E=1``, a key is set, and the
``deepagents`` extra is installed::

    pip install -e ".[deepagents,test]"
    PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN_FILE=~/.config/pt-climb/dev.key \\
        pytest tests/live/test_deepagents_cli_provider.py

With ``deepagents-code`` installed too (Python 3.14), the second test drives the
CLI's own ``create_sandbox``, which finds the provider through its entry point.
The key comes from ``PT_TOKEN_FILE`` or ``PT_TOKEN``, and reaches the provider as
``PT_TOKEN``, as in the CLI. Every sandbox is deleted by the test.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Optional

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("PT_E2E"), reason="live — set PT_E2E=1 to run")

pytest.importorskip("deepagents.backends.sandbox")

from platinum import NotFoundError, Platinum  # noqa: E402
from platinum.deepagents import CLI_WORKDIR, PlatinumSandboxProvider  # noqa: E402

DEFAULT_API_URL = "https://api-dev.platinum.dev"


def _token() -> Optional[str]:
    path = os.environ.get("PT_TOKEN_FILE")
    if path:
        return Path(path).expanduser().read_text().strip() or None
    return os.environ.get("PT_TOKEN") or None


@pytest.fixture
def cli_env(monkeypatch: pytest.MonkeyPatch) -> Platinum:
    token = _token()
    if token is None:
        pytest.skip("no Platinum key: set PT_TOKEN_FILE or PT_TOKEN")
    monkeypatch.setenv("PT_TOKEN", token)
    monkeypatch.setenv("PT_API_URL", os.environ.get("PT_API_URL") or DEFAULT_API_URL)
    return Platinum()


def _gone(client: Platinum, sandbox_id: str) -> bool:
    try:
        return client.sandboxes.get(sandbox_id).get("state") == "deleted"
    except NotFoundError:
        return True


def test_create_execute_attach_delete(cli_env: Platinum) -> None:
    provider = PlatinumSandboxProvider()
    backend = provider.get_or_create(cpu=1, ram_mb=1024)
    try:
        r = backend.execute("pwd; echo cli > note.txt; grep ^ID= /etc/os-release", timeout=30)
        assert (r.exit_code, r.output) == (0, f"{CLI_WORKDIR}\nID=debian\n")
        attached = provider.get_or_create(sandbox_id=backend.id)
        assert attached.execute("cat note.txt", timeout=30).output == "cli\n"
    finally:
        provider.delete(sandbox_id=backend.id)
    assert _gone(cli_env, backend.id)


def test_the_cli_creates_and_deletes_through_its_registry(cli_env: Platinum) -> None:
    factory = pytest.importorskip("deepagents_code.integrations.sandbox_factory")
    with factory.create_sandbox("platinum") as backend:
        assert backend.execute("pwd", timeout=30).output == f"{CLI_WORKDIR}\n"
        sandbox_id = backend.id
    assert _gone(cli_env, sandbox_id)
