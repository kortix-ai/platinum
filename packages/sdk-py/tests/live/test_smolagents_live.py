"""PlatinumExecutor and a smolagents CodeAgent against a live Platinum sandbox.

Opt-in, like ``test_e2e.py``: it skips unless ``PT_E2E=1``, a key is set, and the
``smolagents`` extra is installed::

    pip install -e ".[smolagents,test]"
    PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN_FILE=~/.config/pt-climb/dev.key \\
        pytest tests/live/test_smolagents_live.py

The key comes from ``PT_TOKEN_FILE`` (a path, read here) or ``PT_TOKEN``;
``PT_API_URL`` defaults to Platinum Dev. Every sandbox is deleted by the test.
"""

from __future__ import annotations

import os
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, Optional

import pytest

pytestmark = pytest.mark.skipif(not os.environ.get("PT_E2E"), reason="live — set PT_E2E=1 to run")

pytest.importorskip("smolagents")

from smolagents import CodeAgent, Model  # noqa: E402
from smolagents.models import ChatMessage, MessageRole  # noqa: E402
from smolagents.monitoring import AgentLogger, LogLevel  # noqa: E402
from smolagents.utils import AgentError  # noqa: E402

from platinum import NotFoundError, Platinum  # noqa: E402
from platinum.smolagents import PlatinumExecutor  # noqa: E402

DEFAULT_API_URL = "https://api-dev.platinum.dev"


def _token() -> Optional[str]:
    path = os.environ.get("PT_TOKEN_FILE")
    if path:
        return Path(path).expanduser().read_text().strip() or None
    return os.environ.get("PT_TOKEN") or None


@pytest.fixture(scope="module")
def client() -> Iterator[Platinum]:
    token = _token()
    if token is None:
        pytest.skip("no Platinum key: set PT_TOKEN_FILE or PT_TOKEN")
    c = Platinum(token=token, api_url=os.environ.get("PT_API_URL") or DEFAULT_API_URL)
    yield c
    c.close()


def _gone(client: Platinum, sandbox_id: str) -> bool:
    try:
        return client.sandboxes.get(sandbox_id).get("state") == "deleted"
    except NotFoundError:
        return True


def test_executor_state_errors_timeouts_and_installs(client: Platinum) -> None:
    ex = PlatinumExecutor(["numpy"], AgentLogger(level=LogLevel.OFF), client=client, cpu=1, ram_mb=1024)
    try:
        ex.send_variables({"x": 3})
        assert ex("y = x * 2\ny").output == "6"
        assert ex("import numpy\nint(numpy.arange(5).sum())").output == "10"
        with pytest.raises(AgentError, match="ZeroDivisionError"):
            ex("1/0")
        ex.timeout = 2
        started = time.monotonic()
        with pytest.raises(AgentError, match="maximum execution time"):
            ex("import time\ntime.sleep(30)")
        assert 1.5 <= time.monotonic() - started < 15
        ex.timeout = 30
        assert ex("y").output == "6"  # the interpreter kept its state
        assert ex("s = 'a' * 100_000\nlen(s)").output == "100000"
    finally:
        ex.cleanup()
    assert _gone(client, ex.sandbox.id)


class _Scripted(Model):
    def generate(self, messages: Any, stop_sequences: Any = None, **kwargs: Any) -> ChatMessage:
        if "step_two" not in str(messages):
            code = "import math, platform\nn = math.factorial(10)\nprint(platform.system(), n)"
            return ChatMessage(role=MessageRole.ASSISTANT, content=f"Thought: step_two\n<code>\n{code}\n</code>")
        return ChatMessage(role=MessageRole.ASSISTANT,
                           content="Thought: done.\n<code>\nfinal_answer(platform.system() + ' ' + str(n))\n</code>")


def test_a_code_agent_runs_its_code_in_the_sandbox(client: Platinum) -> None:
    executor = PlatinumExecutor(logger=AgentLogger(level=LogLevel.OFF), client=client, cpu=1, ram_mb=1024)
    with CodeAgent(tools=[], model=_Scripted(), executor=executor, verbosity_level=LogLevel.OFF) as agent:
        assert agent.run("Which system, and what is 10!?") == "Linux 3628800"
    assert _gone(client, executor.sandbox.id)
