"""LangChain's sandbox standard test suite against a live Platinum sandbox.

``SandboxIntegrationTests`` (``langchain-tests``) is the suite LangChain asks
every Deep Agents sandbox integration to pass. This module subclasses it with a
``sandbox`` fixture that creates one small Platinum sandbox for the class and
deletes it afterwards.

Opt-in, like ``test_e2e.py``: it skips unless ``PT_E2E=1``, a key is set, and
``langchain-tests`` plus the ``deepagents`` extra are installed::

    pip install -e ".[deepagents,test]" "langchain-tests>=1.1.9"
    PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN_FILE=~/.config/pt-climb/dev.key \\
        pytest tests/live/test_deepagents_standard.py

The key comes from ``PT_TOKEN_FILE`` (a path, read here) or ``PT_TOKEN``;
``PT_API_URL`` defaults to Platinum Dev. ``PT_TEMPLATE`` (default ``pt-base``),
``PT_CPU`` (1) and ``PT_RAM_MB`` (1024) set the sandbox. Its name starts with
``dastd-``.

Seven standard tests are expected failures, for every ``BaseSandbox`` backend:
they assert contracts ``deepagents`` 0.7 no longer has (relative glob paths,
directories in glob results, ``write`` refusing an existing file). A minimal
local ``BaseSandbox`` fails the same seven. ``strict=True`` turns an unexpected
pass into a failure, so the marks go once the suite or ``deepagents`` changes.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Optional

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("PT_E2E"), reason="live — set PT_E2E=1 to run")

pytest.importorskip("deepagents.backends.sandbox")
_standard = pytest.importorskip("langchain_tests.integration_tests.sandboxes")
pytest.importorskip("pytest_asyncio")  # the suite's async tests run under it (see conftest.py)

from deepagents.backends.protocol import SandboxBackendProtocol  # noqa: E402

from platinum import Platinum  # noqa: E402
from platinum.deepagents import PlatinumSandbox  # noqa: E402

SandboxIntegrationTests = _standard.SandboxIntegrationTests

DEFAULT_API_URL = "https://api-dev.platinum.dev"

_RELATIVE_GLOB = (
    "langchain-tests 1.1.9 expects glob() paths relative to the search root; deepagents 0.7 "
    "BaseSandbox.glob returns absolute paths, which its permission rules need "
    "(langchain-ai/langchain#41511)"
)
_GLOB_DIRECTORIES = (
    "langchain-tests 1.1.9 expects glob('*') to list directories; deepagents 0.7 BaseSandbox.glob "
    "matches files only (langchain-ai/langchain#39948)"
)
_WRITE_OVERWRITES = (
    "langchain-tests 1.1.9 expects write() to refuse an existing file; deepagents 0.7 "
    "BackendProtocol.write creates or overwrites it (langchain-ai/langchain#41511)"
)


def _token() -> Optional[str]:
    path = os.environ.get("PT_TOKEN_FILE")
    if path:
        token = Path(path).expanduser().read_text().strip()
        return token or None
    return os.environ.get("PT_TOKEN") or None


class TestPlatinumSandboxStandard(SandboxIntegrationTests):
    @pytest.fixture(scope="class")
    def sandbox(self) -> Iterator[PlatinumSandbox]:
        token = _token()
        if token is None:
            pytest.skip("no Platinum key: set PT_TOKEN_FILE or PT_TOKEN")
        client = Platinum(token=token, api_url=os.environ.get("PT_API_URL") or DEFAULT_API_URL)
        try:
            backend = PlatinumSandbox.create(
                client=client,
                template=os.environ.get("PT_TEMPLATE") or "pt-base",
                name=f"dastd-{uuid.uuid4().hex[:10]}",
                cpu=int(os.environ.get("PT_CPU") or 1),
                ram_mb=int(os.environ.get("PT_RAM_MB") or 1024),
            )
            try:
                yield backend
            finally:
                backend.close()  # create() made it, so close() deletes it
        finally:
            client.close()

    @pytest.mark.xfail(reason=_RELATIVE_GLOB, strict=True)
    def test_glob(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_RELATIVE_GLOB, strict=True)
    def test_glob_basic_pattern(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob_basic_pattern(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_RELATIVE_GLOB, strict=True)
    def test_glob_hidden_files_explicitly(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob_hidden_files_explicitly(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_RELATIVE_GLOB, strict=True)
    def test_glob_with_character_class(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob_with_character_class(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_RELATIVE_GLOB, strict=True)
    def test_glob_with_question_mark(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob_with_question_mark(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_GLOB_DIRECTORIES, strict=True)
    def test_glob_with_directories(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_glob_with_directories(sandbox_backend, sandbox_test_root)

    @pytest.mark.xfail(reason=_WRITE_OVERWRITES, strict=True)
    def test_write_existing_file_fails(self, sandbox_backend: SandboxBackendProtocol, sandbox_test_root: str) -> None:
        super().test_write_existing_file_fails(sandbox_backend, sandbox_test_root)
