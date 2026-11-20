"""The flow behind compat.openai_agents_provider (checks_compat_openai_agents.py), run as __main__ by the
OpenAI Agents SDK venv with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): one `CREATED <sandbox id>` line per sandbox the provider makes, as soon as it exists,
then one `RESULT <json>` line. Any exception propagates: the check reads the exit code and stderr.
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, os.environ["GIGA_SDK_PY"])

from agents.sandbox.errors import ExecTimeoutError  # noqa: E402
from platinum.openai_agents import PlatinumSandboxClient, PlatinumSandboxClientOptions  # noqa: E402


class _Client(PlatinumSandboxClient):
    async def _create_backend(self, state, *, env, name):  # type: ignore[no-untyped-def,override]
        sandbox = await super()._create_backend(state, env=env, name=name)
        print("CREATED", sandbox.id, flush=True)
        return sandbox


def _options(tag: str) -> PlatinumSandboxClientOptions:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    run = os.environ["GIGA_RUN"]
    return PlatinumSandboxClientOptions(
        template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb,
        name=f"giga-oai-{tag}-{run[-6:]}", metadata={"giga_run": run}, env={"GIGA_OAI": "from-options"},
    )


async def main() -> dict[str, object]:
    out: dict[str, object] = {}
    client = _Client(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    try:
        first = await client.create(options=_options("a"))
        await first.start()
        # openai-agents runs every command as `sh -lc`, so a template whose login profile prints (the lane's conda
        # image prints /opt/conda/bin/xz) prefixes every stdout. Record that prefix once; flow_errors strips it.
        out["login_banner"] = (await first.exec("true", timeout=30)).stdout.decode()
        t = time.perf_counter()
        r = await first.exec('echo "$GIGA_OAI"; pwd; exit 3', timeout=30)
        out["exec_ms"] = round(1000 * (time.perf_counter() - t))
        out["exec"] = {"stdout": r.stdout.decode(), "exit_code": r.exit_code}
        t = time.perf_counter()
        try:
            await first.exec("sleep 5", timeout=1)
            out["timeout"] = "returned"
        except ExecTimeoutError:
            out["timeout"] = "ExecTimeoutError"
        out["timeout_s"] = round(time.perf_counter() - t, 2)
        await first.write(Path("notes/giga.txt"), io.BytesIO(b"giga-oai\n"))
        out["read"] = (await first.read(Path("notes/giga.txt"))).read().decode()
        archive = (await first.persist_workspace()).read()
        out["archive_bytes"] = len(archive)
        await first.aclose()

        second = await client.create(options=_options("b"))
        await second.start()
        await second.hydrate_workspace(io.BytesIO(archive))
        out["hydrated"] = (await second.exec("cat notes/giga.txt", timeout=30)).stdout.decode()
        await second.aclose()
    finally:
        await client.close()
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(asyncio.run(main())), flush=True)
