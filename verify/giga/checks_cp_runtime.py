"""The control plane runs with the JavaScriptCore options its systemd unit sets (infra/systemd/platinum-control-plane@.service).

The unit keeps the control plane's compiled code across idle: BUN_JSC_optimizedCodeAgingQuietSeconds and
BUN_JSC_codeBlockAgingLeaseMultiplier. Bun refuses to start on an option its JSC does not know, which
apps/api/src/cpUnitJscOptions.test.ts proves for the Bun the deploy installs; this check reads what the answering
control-plane process actually runs with (GET /internal/admin/runtime: its Bun and its BUN_JSC_* environment) and
compares it with the unit in this checkout.

It fails when the route answers anything but 200 or 404, or a body without its `jsc` map; when the answering
process runs a JSC option the unit sets with another value, a BUN_JSC_* the unit does not set (a stale unit or a stray
override), or only some of them; and when a process inside the unit (GET /internal/admin/runtime's `unit` is
platinum-control-plane@*) runs none of them, which is the options lost on the way to the process. A process outside
that unit (the load lane's platinum-lane-cp, a local stack) running none of them is reported, not failed: it runs Bun's
defaults, which is what it ran before. A target that overrides the options on purpose (node.env) fails here: say so in
its meta.not_applicable. On an API without the route (a release before it, read from this checkout's git by the
sourceVersion GET / names; a release that has the route and answers 404 fails), or without the operator key
(meta.admin_key_file), it records why and passes on the answer of GET /health alone. It changes nothing.
"""
from __future__ import annotations

import os
import re
import subprocess

from core import Fail, check

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
UNIT = os.path.join(ROOT, "infra", "systemd", "platinum-control-plane@.service")


def _release_has_route(version):
    """Whether the release GET / names (sourceVersion "git:<sha>") serves GET /internal/admin/runtime, read from
    this checkout's git; None when the commit is not known here."""
    sha = version[4:] if isinstance(version, str) and version.startswith("git:") else ""
    if not re.fullmatch(r"[0-9a-f]{7,40}", sha):
        return None
    try:
        src = subprocess.run(["git", "-C", ROOT, "show", f"{sha}:apps/api/src/api/admin.ts"], capture_output=True,
                             text=True, timeout=20, stdin=subprocess.DEVNULL,
                             env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    except Exception:
        return None
    if src.returncode != 0:
        return None
    return ".get('/runtime'" in src.stdout


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return (open(os.path.expanduser(p)).read().strip() or None) if p and os.path.exists(os.path.expanduser(p)) else None


# The unit's options, for a checkout that carries verify/giga alone (the pre-prod gate's candidate tree does: reading
# the unit there raised FileNotFoundError and failed the 427c309d2 gate). test_cp_runtime_unit.py holds this equal to
# the unit's lines, so it can't drift.
UNIT_JSC_OPTIONS = {
    "BUN_JSC_optimizedCodeAgingQuietSeconds": "86400",
    "BUN_JSC_codeBlockAgingLeaseMultiplier": "17280",
}


def _parse_unit(text):
    """{BUN_JSC_name: value} of a unit's `Environment=BUN_JSC_*=...` lines."""
    return dict(re.findall(r"^Environment=(BUN_JSC_\w+)=(\S+)\s*$", text, re.M))


def _unit_options():
    """The unit's JSC options: read from the unit when this checkout has it, else the copy above."""
    try:
        with open(UNIT) as f:
            return _parse_unit(f.read())
    except FileNotFoundError:
        return dict(UNIT_JSC_OPTIONS)


@check("cp.jsc_code_aging", "meta", kind="correctness", cost="light")
def cp_jsc_code_aging(ctx):
    """The answering control-plane process runs with the JSC options the unit sets, and no other BUN_JSC_*."""
    want = _unit_options()
    if not want:
        raise Fail(f"no Environment=BUN_JSC_* line in {UNIT}")
    ctx.metric("unit_jsc_options", len(want))
    admin = _admin(ctx)
    if not admin:
        code, _, _ = ctx.req("GET", "/health", timeout=20)
        if code != 200:
            raise Fail(f"GET /health -> {code}")
        ctx.metric("mode", "as-is")
        return "as-is: no operator key (meta.admin_key_file) to read the process's runtime; /health answered"
    code, b, _ = ctx.req("GET", "/internal/admin/runtime", timeout=20, headers={"Authorization": f"Bearer {admin}"})
    if code == 404:
        # A release that has the route and answers 404 has lost it: only one this checkout cannot name, or one from
        # before the route, passes as-is.
        has = _release_has_route(getattr(ctx.t, "version", ""))
        if has:
            raise Fail(f"GET /internal/admin/runtime -> 404 on {ctx.t.version}, a release that serves it")
        ctx.metric("mode", "as-is")
        why = "a release before it" if has is False else "a release this checkout cannot name"
        return f"as-is: GET /internal/admin/runtime is not on this API ({getattr(ctx.t, 'version', '') or 'unknown release'}, {why})"
    if code != 200 or not isinstance(b, dict) or not isinstance(b.get("jsc"), dict):
        raise Fail(f"GET /internal/admin/runtime -> {code}: {str(b)[:160]}")
    got = b["jsc"]
    unit = b.get("unit") or ""
    ctx.metric("bun", b.get("bun"))
    ctx.metric("unit", unit or None)
    ctx.metric("process_jsc_options", len(got))
    if not got:
        if unit.startswith("platinum-control-plane@"):
            raise Fail(f"process {b.get('pid')} runs in {unit} but with none of its JSC options {sorted(want)}: "
                       "they were lost on the way to the process")
        ctx.note(f"the answering process runs in {unit or 'no systemd unit'}, not platinum-control-plane@: "
                 "Bun's JSC defaults")
        return f"process {b.get('pid')} (bun {b.get('bun')}, {unit or 'no unit'}) runs Bun's JSC defaults; the unit sets {sorted(want)}"
    wrong = {k: (got.get(k), v) for k, v in want.items() if k in got and str(got.get(k)) != v}
    stray = sorted(k for k in got if k not in want)
    missing = sorted(k for k in want if k not in got)
    if wrong or stray:
        raise Fail(f"process {b.get('pid')} JSC options differ from the unit: wrong {wrong}, not in the unit {stray}")
    if missing:
        raise Fail(f"process {b.get('pid')} runs some of the unit's JSC options but not {missing}")
    return f"process {b.get('pid')} (bun {b.get('bun')}) runs the unit's {len(want)} JSC options: {sorted(want)}"
