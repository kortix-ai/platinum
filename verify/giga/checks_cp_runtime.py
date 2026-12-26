"""The control plane runs with the JavaScriptCore options its systemd unit sets (infra/systemd/platinum-control-plane@.service).

The unit keeps the control plane's compiled code across idle: BUN_JSC_optimizedCodeAgingQuietSeconds and
BUN_JSC_useExecutionCountForCodeBlockAging. Bun refuses to start on an option its JSC does not know, which
apps/api/src/cpUnitJscOptions.test.ts proves for the Bun the deploy installs; this check reads what the answering
control-plane process actually runs with (GET /internal/admin/runtime: its Bun and its BUN_JSC_* environment) and
compares it with the unit in this checkout.

It fails when the route answers anything but 200 or 404, when the answering process runs a JSC option the unit sets
with another value, or when it runs a BUN_JSC_* the unit does not set (a stale unit or a stray override). A process
that has none of the unit's options is reported, not failed: a target whose control plane is not started from this
unit (a lane's own runner, a local stack) runs Bun's defaults, which is what it ran before. On an API without the
route (a release before it), or without the operator key (meta.admin_key_file), it records why and passes on the
answer of GET /health alone. It changes nothing.
"""
from __future__ import annotations

import os
import re

from core import Fail, check

UNIT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "infra", "systemd",
                    "platinum-control-plane@.service")


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _unit_options():
    """{BUN_JSC_name: value} of the unit's `Environment=BUN_JSC_*=...` lines."""
    with open(UNIT) as f:
        text = f.read()
    return dict(re.findall(r"^Environment=(BUN_JSC_\w+)=(\S+)\s*$", text, re.M))


@check("cp.jsc_code_aging", "meta", kind="correctness", cost="light")
def cp_jsc_code_aging(ctx):
    """The answering control-plane process runs with the JSC options the unit sets, and no other BUN_JSC_*."""
    want = _unit_options()
    if not want:
        raise Fail(f"no Environment=BUN_JSC_* line in {UNIT}")
    ctx.metric("unit_jsc_options", len(want))
    admin = _admin(ctx)
    if not admin:
        code, _, _ = ctx.req("GET", "/health", timeout=20, retry_503=False)
        if code != 200:
            raise Fail(f"GET /health -> {code}")
        ctx.metric("mode", "as-is")
        return "as-is: no operator key (meta.admin_key_file) to read the process's runtime; /health answered"
    code, b, _ = ctx.req("GET", "/internal/admin/runtime", timeout=20, retry_503=False, headers={"Authorization": f"Bearer {admin}"})
    if code == 404:
        ctx.metric("mode", "as-is")
        return "as-is: GET /internal/admin/runtime is not on this API (a release before it)"
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/runtime -> {code}: {str(b)[:160]}")
    got = b.get("jsc") if isinstance(b.get("jsc"), dict) else {}
    ctx.metric("bun", b.get("bun"))
    ctx.metric("process_jsc_options", len(got))
    if not got:
        ctx.note("the answering process runs none of the unit's JSC options: its control plane is not started from "
                 "infra/systemd/platinum-control-plane@.service (Bun's defaults)")
        return f"process {b.get('pid')} (bun {b.get('bun')}) runs Bun's JSC defaults; the unit sets {sorted(want)}"
    wrong = {k: (got.get(k), v) for k, v in want.items() if k in got and str(got.get(k)) != v}
    stray = sorted(k for k in got if k not in want)
    missing = sorted(k for k in want if k not in got)
    if wrong or stray:
        raise Fail(f"process {b.get('pid')} JSC options differ from the unit: wrong {wrong}, not in the unit {stray}")
    if missing:
        raise Fail(f"process {b.get('pid')} runs some of the unit's JSC options but not {missing}")
    return f"process {b.get('pid')} (bun {b.get('bun')}) runs the unit's {len(want)} JSC options: {sorted(want)}"
