"""Other public surfaces: webhooks CRUD, SSH key injection, and the full SDK/CLI/MCP parity
script (verify/feature-matrix-e2e.sh webhooks; e2e-30 16; verify/client-surface-e2e.ts)."""
from __future__ import annotations

import os
import shutil
import subprocess

import gutil as g
from core import Fail, Skip, check


@check("surface.webhooks_crud", "surface")
def webhooks(ctx):
    """POST /v1/webhooks creates, GET lists, DELETE removes (feature-matrix)."""
    code, b, _ = ctx.req("POST", "/v1/webhooks", {"url": "https://example.com/giga-hook", "events": ["*"]})
    wid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201) or not wid:
        raise Fail(f"webhook create -> {code}: {str(b)[:160]}")
    try:
        code, lst, _ = ctx.req("GET", "/v1/webhooks")
        if code != 200 or wid not in str(lst):
            raise Fail(f"webhook list -> {code}, {wid} missing")
    finally:
        with ctx.cleanup_phase():
            code, b, _ = ctx.req("DELETE", f"/v1/webhooks/{wid}")
    if code not in (200, 204):
        raise Fail(f"webhook delete -> {code}: {str(b)[:160]}")
    if wid in str(ctx.req("GET", "/v1/webhooks")[1]):
        raise Fail("webhook still listed after delete")


@check("surface.ssh_key_injection", "surface")
def ssh_keys(ctx):
    """POST /:id/ssh-keys lands the key in the guest's authorized_keys (e2e-30 16)."""
    sid, _ = ctx.create()
    pub = f"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGiga{ctx.run_id[-8:].replace('-', 'x')}Test giga@eval"
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/ssh-keys", {"keys": [pub]})
    if code not in (200, 201):
        raise Fail(f"ssh-keys -> {code}: {str(b)[:160]}")
    out = ctx.exec(sid, "cat /root/.ssh/authorized_keys 2>/dev/null", check_rc=False)[0]
    if pub.split()[1] not in out:
        raise Fail("the injected key is not in /root/.ssh/authorized_keys")


@check("surface.client_surface_parity_script", "surface", cost="heavy")
def client_surface(ctx):
    """Runs verify/client-surface-e2e.ts (REST + both SDKs + CLI + MCP) against Development's QA
    tenant. Development only, as the script itself enforces; needs bun and PT_QA_API_KEY."""
    if ctx.t.name != "dev":
        raise Skip("client-surface-e2e.ts runs against Development only")
    if not shutil.which("bun") or not os.environ.get("PT_QA_API_KEY"):
        raise Skip("needs bun and PT_QA_API_KEY")
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "client-surface-e2e.ts")
    r = subprocess.run(["bun", script], capture_output=True, text=True, timeout=3600,
                       env={**os.environ, "PT_API_URL": ctx.t.api})
    ctx.metric("tail", r.stdout[-400:])
    if r.returncode != 0:
        raise Fail(f"client-surface-e2e.ts exit {r.returncode}: {(r.stderr or r.stdout)[-400:]}")
