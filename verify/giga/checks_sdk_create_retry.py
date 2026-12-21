"""A create the API saved and then answered 503 is not sent again, in either SDK.

Some 503s come after a create was saved: tcp_ports_exhausted (a sandbox created without its exposures),
unavailable (a lost COMMIT acknowledgement), browser_not_ready (the browser is kept). The SDKs used to send
any 503 again on any POST, so each of those made another sandbox. A live API cannot be made to answer one
on demand, so each check drives the repo's own SDK with a transport that forwards every request to the live
API untouched and, for POST /v1/sandboxes only, swaps the real 201 for the 503 the API sends when a create's
TCP exposures could not open, naming the sandbox it made. Every forwarded create really made a sandbox: the
check counts them (exactly one) and deletes every one, whatever the SDK did.

sdk.create_503_once drives the Python SDK (packages/sdk-py) in process; sdk.create_503_once_ts the TypeScript
SDK (packages/sdk-ts/src) under bun (Skip without bun or the source).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile

from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "packages", "sdk-py"))
SDK_TS = os.path.normpath(os.path.join(HERE, "..", "..", "packages", "sdk-ts", "src", "index.ts"))

# The API's own answer (api/sandboxes.ts, an expose that could not open its TCP ports), for the sandbox made.
def _saved_503(sid: str) -> dict:
    return {"error": f"no free TCP port; sandbox {sid} was created without its exposures",
            "code": "tcp_ports_exhausted", "sandbox_id": sid}


def _judge(ctx, made: list, outcome: str) -> None:
    for sid in made:
        ctx.adopt(sid)
    if len(made) != 1:
        raise Fail(f"one create call made {len(made)} sandboxes ({', '.join(made)}): a create the API saved and answered "
                   f"503 was sent again ({outcome})")
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{made[0]}")
    if code != 200:
        raise Fail(f"the one sandbox made, {made[0]}, answers GET with HTTP {code}: {str(row)[:160]}")
    ctx.note(f"one create call, one sandbox ({made[0]}); the caller got {outcome}")


@check("sdk.create_503_once", "meta", cost="light")
def create_503_once(ctx):
    """Python SDK: a sandbox create saved and answered 503 tcp_ports_exhausted is sent once."""
    import httpx
    from platinum import Platinum, PlatinumError

    made: list = []

    class SavedThen503(httpx.HTTPTransport):
        def handle_request(self, request):
            response = super().handle_request(request)
            if request.method == "POST" and request.url.path.rstrip("/") == "/v1/sandboxes":
                response.read()
                body = json.loads(response.content or b"{}")
                if response.status_code in (200, 201) and isinstance(body, dict) and body.get("id"):
                    made.append(body["id"])
                    return httpx.Response(503, json=_saved_503(body["id"]), request=request)
            return response

    cpu, ram, disk = ctx.t.shape
    ctx.reserve(4)   # the old rule sent it 4 times; every one is counted and deleted
    with Platinum(token=ctx.t.key, api_url=ctx.t.api, transport=SavedThen503()) as pt:
        try:
            pt.sandboxes.create(template=ctx.t.template, cpu=cpu, ram_mb=ram, disk_gb=disk,
                                metadata={"giga_run": ctx.run_id})
            outcome = "a sandbox (no error)"
        except PlatinumError as e:
            outcome = f"{e.status} {e.code}"
    if not made:
        raise Fail(f"the create made no sandbox on {ctx.t.api}: {outcome}")
    _judge(ctx, made, outcome)
    if outcome != "503 tcp_ports_exhausted":
        raise Fail(f"the caller got {outcome}, not the API's 503 tcp_ports_exhausted")


TS_FLOW = r"""
import { Platinum } from %(sdk)s;
const env = process.env;
const made = [];
const fetchVia = async (url, init) => {
  const res = await fetch(url, init);
  const u = new URL(String(url));
  if ((init?.method ?? 'GET') === 'POST' && u.pathname.replace(/\/$/, '') === '/v1/sandboxes' && res.status < 300) {
    const body = await res.json().catch(() => ({}));
    if (body?.id) {
      made.push(body.id);
      console.log('MADE ' + body.id);
      const answer = { error: `no free TCP port; sandbox ${body.id} was created without its exposures`, code: 'tcp_ports_exhausted', sandbox_id: body.id };
      return new Response(JSON.stringify(answer), { status: 503, headers: { 'content-type': 'application/json' } });
    }
  }
  return res;
};
const spec = JSON.parse(env.GIGA_SPEC);
let outcome = 'a sandbox (no error)';
try {
  await new Platinum({ token: env.GIGA_KEY, apiUrl: env.GIGA_API, fetch: fetchVia }).sandboxes.create(spec);
} catch (e) {
  outcome = `${e?.status} ${e?.code}`;
}
console.log('RESULT ' + JSON.stringify({ made, outcome }));
"""


@check("sdk.create_503_once_ts", "meta", cost="light")
def create_503_once_ts(ctx):
    """TypeScript SDK: a sandbox create saved and answered 503 tcp_ports_exhausted is sent once."""
    if not shutil.which("bun"):
        raise Skip("needs bun")
    if not os.path.exists(SDK_TS):
        raise Skip(f"no TypeScript SDK source at {SDK_TS}")
    cpu, ram, disk = ctx.t.shape
    spec = {"template": ctx.t.template, "cpu": cpu, "ram_mb": ram, "disk_gb": disk, "metadata": {"giga_run": ctx.run_id}}
    ctx.reserve(4)
    with tempfile.TemporaryDirectory(prefix="giga-create-503-") as d:
        flow = os.path.join(d, "flow.mjs")
        with open(flow, "w") as f:
            f.write(TS_FLOW % {"sdk": json.dumps(SDK_TS)})
        env = {k: v for k, v in os.environ.items() if not k.startswith(("PLATINUM_", "PT_"))}
        env.update(GIGA_KEY=ctx.t.key, GIGA_API=ctx.t.api.rstrip("/"), GIGA_SPEC=json.dumps(spec))
        p = subprocess.run(["bun", flow], capture_output=True, text=True, timeout=600, cwd=d, env=env)
    made, result = [], None
    for line in p.stdout.splitlines():
        if line.startswith("MADE "):
            made.append(line.split()[1])
        elif line.startswith("RESULT "):
            result = json.loads(line[len("RESULT "):])
    if result is None:
        for sid in made:
            ctx.adopt(sid)
        raise Fail(f"the flow printed no result (exit {p.returncode}): {(p.stderr or p.stdout)[-400:]}")
    if not made:
        raise Fail(f"the create made no sandbox on {ctx.t.api}: {result['outcome']}")
    _judge(ctx, made, result["outcome"])
    if result["outcome"] != "503 tcp_ports_exhausted":
        raise Fail(f"the caller got {result['outcome']}, not the API's 503 tcp_ports_exhausted")
