"""The flow behind compat.deepagents_cli_provider (checks_compat_deepagents.py), run as __main__ by the Deep Agents
venv with this checkout's packages/sdk-py first on sys.path. It imports nothing from giga.

It drives PlatinumSandboxProvider, the `platinum` provider of the Deep Agents CLI (`dcode --sandbox platinum`), the
way the CLI does: get_or_create with the config's params, the agent's execute in the CLI working directory, an
attach by --sandbox-id, then delete. The CLI itself (deepagents-code) needs Python 3.14 and is not in the venv.

Input (environment): GIGA_SDK_PY, GIGA_API, GIGA_KEY, GIGA_TEMPLATE, GIGA_SHAPE (JSON [cpu, ram_mb, disk_gb]),
GIGA_RUN. Output (stdout): `CREATED <sandbox id>` as soon as the sandbox exists, then one `RESULT <json>` line.
"""
from __future__ import annotations

import json
import os
import sys
import time
from typing import Any

sys.path.insert(0, os.environ["GIGA_SDK_PY"])
# The CLI hands the provider the workspace environment; PT_TOKEN and PT_API_URL are what it reads.
os.environ["PT_TOKEN"] = os.environ["GIGA_KEY"]
os.environ["PT_API_URL"] = os.environ["GIGA_API"]

from platinum import NotFoundError, Platinum  # noqa: E402
from platinum.deepagents import CLI_WORKDIR, PlatinumSandboxProvider  # noqa: E402


def main() -> dict[str, Any]:
    cpu, ram_mb, disk_gb = json.loads(os.environ["GIGA_SHAPE"])
    provider = PlatinumSandboxProvider()
    t0 = time.monotonic()
    backend = provider.get_or_create(template=os.environ["GIGA_TEMPLATE"], cpu=cpu, ram_mb=ram_mb, disk_gb=disk_gb,
                                     metadata={"giga_run": os.environ["GIGA_RUN"]})
    print("CREATED", backend.id, flush=True)
    out: dict[str, Any] = {"create_ms": round((time.monotonic() - t0) * 1000), "workdir": CLI_WORKDIR}
    try:
        t0 = time.monotonic()
        r = backend.execute(f"pwd; echo {os.environ['GIGA_RUN']} > note.txt; exit 3", timeout=30)
        out["execute_ms"] = round((time.monotonic() - t0) * 1000)
        out["execute"] = {"output": r.output, "exit_code": r.exit_code}
        attached = provider.get_or_create(sandbox_id=backend.id)
        r = attached.execute("cat note.txt", timeout=30)
        out["attached"] = {"same_id": attached.id == backend.id, "output": r.output}
    finally:
        provider.delete(sandbox_id=backend.id)
    client = Platinum(token=os.environ["GIGA_KEY"], api_url=os.environ["GIGA_API"])
    try:
        out["state_after_delete"] = client.sandboxes.get(backend.id).get("state")
    except NotFoundError:
        out["state_after_delete"] = "not_found"
    return out


if __name__ == "__main__":
    print("RESULT", json.dumps(main()), flush=True)
