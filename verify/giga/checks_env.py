"""Sandbox environment: create-time envVars, PATCH /:id/env (merge, null removes), and
what survives a stop/start. Contract: apps/api/src/api/sandboxes.ts PATCH /:id/env —
exec injects the sandbox's envVars per call, so a PATCH reaches the NEXT exec; a running
process keeps the environment it started with."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check


def _env(ctx, sid, key):
    return ctx.exec(sid, f"printf '%s' \"${{{key}-UNSET}}\"", check_rc=False)[0]


@check("env.create_env_visible", "env")
def create_env(ctx):
    """envVars set at create are visible to exec."""
    sid, _ = ctx.create(envVars={"GIGA_A": "alpha", "GIGA_SPACE": "a b c"})
    if _env(ctx, sid, "GIGA_A") != "alpha" or _env(ctx, sid, "GIGA_SPACE") != "a b c":
        raise Fail(f"create envVars not visible: GIGA_A={_env(ctx, sid, 'GIGA_A')!r}")


@check("env.patch_merges_and_reaches_new_exec", "env")
def patch_env(ctx):
    """PATCH env adds and changes keys, null removes one, untouched keys stay; the next exec sees all
    of it, removals included, and the receipt says so (applies = next_exec on a running sandbox)."""
    sid, _ = ctx.create(envVars={"GIGA_KEEP": "k", "GIGA_DROP": "d", "GIGA_CHG": "old"})
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": {"GIGA_NEW": "n", "GIGA_CHG": "new", "GIGA_DROP": None}})
    if code != 200:
        raise Fail(f"PATCH env -> {code}: {str(b)[:160]}")
    applies = (b or {}).get("applies") if isinstance(b, dict) else None
    time.sleep(1.5)  # the CP's exec row cache lives ~1 s
    got = {k: _env(ctx, sid, k) for k in ("GIGA_KEEP", "GIGA_DROP", "GIGA_CHG", "GIGA_NEW")}
    want = {"GIGA_KEEP": "k", "GIGA_DROP": "UNSET", "GIGA_CHG": "new", "GIGA_NEW": "n"}
    if got != want:
        raise Fail(f"after PATCH the next exec sees {got}, wanted {want}")
    if applies != "next_exec":
        raise Fail(f"the next exec saw the PATCH, but the receipt says applies={applies!r}, not 'next_exec'")


@check("env.patch_survives_stop_start", "env")
def patch_survives(ctx):
    """A PATCHed value is still there after stop/start (the bug PATCH /env exists to fix)."""
    sid, _ = ctx.create(envVars={"GIGA_TOKEN": "v1"})
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": {"GIGA_TOKEN": "v2"}})
    if code != 200:
        raise Fail(f"PATCH env -> {code}: {str(b)[:160]}")
    g.stop(ctx, sid)
    g.start(ctx, sid)
    time.sleep(1.5)
    if _env(ctx, sid, "GIGA_TOKEN") != "v2":
        raise Fail(f"after stop/start the token reads {_env(ctx, sid, 'GIGA_TOKEN')!r}, wanted the PATCHed v2")


@check("env.patch_validation", "env")
def patch_validation(ctx):
    """A malformed env body is a 400 invalid_env, not a 500."""
    sid, _ = ctx.create()
    code, b, _ = ctx.req("PATCH", f"/v1/sandboxes/{sid}/env", {"env": "not-an-object"}, retry_503=False)
    if code != 400:
        raise Fail(f"malformed env -> {code}: {str(b)[:160]}")
    if isinstance(b, dict) and b.get("code") not in (None, "invalid_env"):
        raise Fail(f"malformed env code {b.get('code')!r}, wanted invalid_env")


# ---- a big create-time env at cold boot (pt-init's parse, 2026-11-10) --------------------------

_BOOT_PROBE = r"""A=
for p in /proc/[0-9]*; do
  [ "$(cat "$p/comm" 2>/dev/null)" = invm-agent ] || continue
  set -- $(cat "$p/stat" 2>/dev/null); [ "$4" = 1 ] && { A=${p#/proc/}; echo "ASTART ${22} $(getconf CLK_TCK)"; break; }
done
dmesg 2>/dev/null | grep -m1 'Run /' | sed 's/^\[ *\([0-9.]*\)\].*/INIT \1/'
[ -n "$A" ] && tr '\0' '\n' < "/proc/$A/environ" > /tmp/giga-agent-env
echo "BIG $(sed -n 's/^GIGA_BIG_0=//p' /tmp/giga-agent-env | tr -d '\n' | sha256sum | cut -c1-16)"
echo "VARS $(grep -c '^GIGA_VAR_' /tmp/giga-agent-env)"
for k in GIGA_SPACES GIGA_GLOB GIGA_SUBST; do v=$(sed -n "s/^$k=//p" /tmp/giga-agent-env); printf '%s %s\n' "$k" "$(printf '%s' "$v" | base64 | tr -d '\n')"; done
[ -e /tmp/giga-pwned ] && echo PWNED; echo END"""

# The parse this template's pt-init does at boot, timed on this guest's own create-time env
# (/etc/environment, which pt-init copied from /etc/pt-env): the function exactly as baked into
# /sbin/pt-init, under the image's /bin/sh, best of 3.
_PARSE_PROBE = r"""sed -n '/^_pt_export_env_file() {/,/^}/p' /sbin/pt-init > /tmp/giga-fn.sh
[ -s /tmp/giga-fn.sh ] || { echo NOFN; exit 0; }
echo "BYTES $(wc -c < /etc/environment)"
for i in 1 2 3; do
  s=$(date +%s%N); sh -c '. /tmp/giga-fn.sh; _pt_export_env_file /etc/environment'; e=$(date +%s%N)
  echo "PARSE $(( (e - s) / 1000000 ))"
done"""


def _boot_gap(ctx, sid):
    """(ms from the kernel running /init to invm-agent's start, {facts from the agent's environ})."""
    out = ctx.exec(sid, _BOOT_PROBE)[0]
    facts = {}
    for ln in out.splitlines():
        k, _, v = ln.partition(" ")
        facts[k] = v
    try:
        tick, hz = facts["ASTART"].split()
        gap = int(tick) / int(hz) * 1000 - float(facts["INIT"]) * 1000
    except (KeyError, ValueError) as e:
        raise Fail(f"{sid}: no boot timeline ({e}): {out[:300]!r}")
    return gap, facts


@check("env.large_env_boot_parse", "env", cost="heavy")
def large_env_boot_parse(ctx):
    """A sandbox created with a ~190 KB env (Kortix's shape: two ~90 KB values and 36 small ones)
    from a fresh from-image template: the agent pt-init started carries every value exactly
    (spaces, a glob, a command substitution, never run), and the env parse baked into that
    template's pt-init takes under 30 ms on the guest's own env. The old `while read` loop cost
    dash a read(2) per byte: 152-161 ms at 186 KB in a lane guest, +165 ms before invm-agent
    started, 600 vs 386 ms guest ready on prod (2026-11-10). The boot gap (/init to the agent's
    start, small vs big env) is reported, not asserted: it moves with the host's CPU."""
    import base64 as b64
    import hashlib
    import os
    import random
    import re

    from checks_deep_template import shared_template
    _, name = shared_template(ctx)
    rnd = random.Random(ctx.run_id)
    word = lambda n: b64.b64encode(os.urandom(n * 3 // 4 + 3)).decode()[:n]
    env = {"GIGA_BIG_0": word(98_000), "GIGA_BIG_1": word(81_000),
           "GIGA_SPACES": "  lead and trail  ", "GIGA_GLOB": "*", "GIGA_SUBST": "$(touch /tmp/giga-pwned) `touch /tmp/giga-pwned`"}
    env.update({f"GIGA_VAR_{i}": word(rnd.randint(16, 400)) for i in range(36)})
    gaps = {}
    for label, e in (("small", {"GIGA_SMALL": "1"}), ("big", env)):
        sid, _ = ctx.create(template=name, shape=(1, 1024, 10), envVars=e)
        gap, facts = _boot_gap(ctx, sid)
        gaps[label] = gap
        ctx.metric(f"init_to_agent_ms_{label}_env", round(gap))
        if label == "big":
            want = hashlib.sha256(env["GIGA_BIG_0"].encode()).hexdigest()[:16]
            if facts.get("BIG") != want:
                raise Fail(f"the agent pt-init started has GIGA_BIG_0 sha {facts.get('BIG')}, wanted {want}")
            if facts.get("VARS") != "36":
                raise Fail(f"the agent pt-init started has {facts.get('VARS')} of 36 GIGA_VAR_* values")
            for k in ("GIGA_SPACES", "GIGA_GLOB", "GIGA_SUBST"):
                got = b64.b64decode(facts.get(k) or "").decode(errors="replace")
                if got != env[k]:
                    raise Fail(f"the agent pt-init started has {k}={got!r}, wanted {env[k]!r}")
            if "PWNED" in facts:
                raise Fail("an env value was executed at boot (/tmp/giga-pwned exists)")
            out = ctx.exec(sid, _PARSE_PROBE)[0]
            if "NOFN" in out:
                raise Fail("this template's /sbin/pt-init has no _pt_export_env_file")
            size = int((re.search(r"BYTES (\d+)", out) or [0, 0])[1])
            runs = [int(x) for x in re.findall(r"PARSE (\d+)", out)]
            if size < 180_000 or len(runs) != 3:
                raise Fail(f"parse probe: /etc/environment {size} B, runs {runs}: {out[:200]!r}")
            parse_ms = min(runs)
            ctx.metric("pt_init_env_parse_ms_190kb", parse_ms)
        ctx.delete(sid)
    ctx.metric("init_to_agent_extra_ms_190kb_env", round(gaps["big"] - gaps["small"]))
    if parse_ms > 30:
        raise Fail(f"pt-init's env parse takes {parse_ms} ms on a {size} B env (best of {runs}); "
                   f"/init to invm-agent {gaps['big']:.0f} ms vs {gaps['small']:.0f} ms with a small env. "
                   "Byte-at-a-time `read` again?")
