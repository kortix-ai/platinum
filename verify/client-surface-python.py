"""Sync and async source SDKs against the parent fixture's Development guest."""
import asyncio
import os
import sys

from platinum import Platinum
from platinum.aio import AsyncPlatinum

assert os.environ.get("PT_API_URL") == "https://api-dev.platinum.dev"
sandbox_id = sys.argv[1]
assert sandbox_id.startswith("sbx_")

with Platinum() as client:
    assert client.sandboxes.get(sandbox_id)["api_url"] == os.environ["PT_API_URL"]
    sandbox = client.sandboxes.connect(sandbox_id)
    assert sandbox.refresh()["state"] == "running"
    result = sandbox.sh("printf python-client").check()
    assert result.stdout == "python-client"
    data = bytes(range(256)) * 257
    sandbox.files.write("/tmp/qa-client/python.bin", data)
    assert sandbox.files.read("/tmp/qa-client/python.bin") == data
    assert sandbox.files.stat("/tmp/qa-client/python.bin")["size"] == len(data)
    result = sandbox.run_code("print(6*7)", lang="python")
    assert result.exit_code == 0 and result.stdout.strip() == "42"
    assert any(row["id"] == sandbox.id for row in client.sandboxes.list()["rows"])


async def async_checks():
    async with AsyncPlatinum() as client:
        assert (await client.sandboxes.get(sandbox_id))["api_url"] == os.environ["PT_API_URL"]
        sandbox = await client.sandboxes.connect(sandbox_id)
        result = await sandbox.sh("printf async-client")
        assert result.exit_code == 0 and result.stdout == "async-client"
        await sandbox.files.write("/tmp/qa-client/async.bin", data)
        assert await sandbox.files.read("/tmp/qa-client/async.bin") == data
        assert any(row["id"] == sandbox.id for row in (await client.sandboxes.list())["rows"])


asyncio.run(async_checks())
print("Python sync and async live assertions passed")
