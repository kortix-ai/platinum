"""The unlocked browser (flags.browser_unlocked, org override `browserUnlocked`; browsers/unlocked.ts, image.ts
UNLOCKED_SWITCHES): a full browser of a granted org starts Chromium with site isolation off; a restricted browser of the
same org never does; and a page reads the same of the unlocked browser as the camouflage checks want of every browser.

browsers.unlocked grants `browserUnlocked` and camouflage wave 3 to its own org with the target's operator credential
(Skip without one), waits for the config to reach the control plane, and then:
  - a full browser: Chromium's own command line (read in the guest) has --disable-site-isolation-trials and both
    features in --disable-features, and the camouflage check's page (checks_browsers_camouflage.PAGE) reads Chrome's
    answers (problems() is None); and a load-profile into it is refused with 409 browser_unlocked (a profile's sessions
    never run with site isolation off; profiles.ts loadProfile reads browsers.unlocked_at);
  - a restricted browser of the same org: its Chromium has none of them (unlocked.ts refuses it, and so does the guest);
  - with the grant off again, a full browser: none of them.
Each browser is deleted and both grants are put back as they were.
"""
import os
import time

from core import Fail, check
from checks_browsers import browsers_on, failure_metric
from checks_browsers_camouflage import probe, problems, wave3_granted

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
SWITCH = "--disable-site-isolation-trials"
FEATURES = ("IsolateOrigins", "site-per-process")  # image.ts UNLOCKED_SWITCHES
# The browser process's own command line, one switch a line (a child's has --type= somewhere: its argv is one string).
GUEST = ("for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chrom*) "
         "c=$(tr '\\0' '\\n' <$d/cmdline 2>/dev/null); printf '%s\\n' \"$c\" | grep -q -- '--type=' && continue; "
         "printf '%s\\n' \"$c\" | grep -E -- '^--disable-site-isolation-trials$|^--disable-features='; echo main;; esac; done")


def unlocked_switches(out):
    """(whether the browser process was seen, whether it runs with every unlocked switch, with any of them)."""
    seen = "main" in out.split()
    feats = []
    for line in out.splitlines():
        if line.startswith("--disable-features="):
            feats = line[len("--disable-features="):].split(",")
    have = [SWITCH in out.split()] + [f in feats for f in FEATURES]
    return seen, all(have), any(have)


def verdict(label, want, out):
    seen, every, some = unlocked_switches(out)
    if not seen:
        return f"{label}: no Chromium browser process in the guest"
    if want and not every:
        return f"{label}: Chromium runs without site isolation off ({SWITCH}, {', '.join(FEATURES)})"
    if not want and some:
        return f"{label}: Chromium runs with an unlocked switch it must not have"
    return None


def load_refused(code, body):
    """None when a load-profile into an unlocked browser was refused as it must be, else what came back."""
    if code == 409 and isinstance(body, dict) and body.get("code") == "browser_unlocked":
        return None
    return f"load-profile into the unlocked browser -> {code}: {str(body)[:200]}"


def _load_profile_refused(ctx, browser_id):
    code, p, _ = ctx.req("POST", "/v1/browsers/profiles", {"name": f"giga-unlocked-{os.urandom(4).hex()}"})
    if code != 201 or not isinstance(p, dict):
        raise Fail(f"create a profile -> {code}: {str(p)[:200]}")
    try:
        code, r, _ = ctx.req("POST", f"/v1/browsers/{browser_id}/load-profile", {"profile_id": p["id"]}, timeout=240, retry_503=False)
        bad = load_refused(code, r)
        if bad:
            raise Fail(bad)
    finally:
        ctx.req("DELETE", f"/v1/browsers/profiles/{p['id']}")


def _browser(ctx, label, body, want, camo):
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": f"giga-unlocked-{label}", **body}, timeout=240, retry_503=False)
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
        raise Fail(f"{label} browser create -> {code}: {str(b)[:200]}")
    try:
        out = ctx.exec(b["sandbox_id"], GUEST, check_rc=False)[0]
        bad = verdict(label, want, out)
        if bad:
            raise Fail(bad)
        if camo:
            r, gesture_popup = probe(b["cdp_url"])
            bad = problems(r, gesture_popup)
            if bad:
                raise Fail(f"{label}: unlocked, {bad}")
        if want:
            _load_profile_refused(ctx, b["id"])
        return {"browser": label, "unlocked": want}
    finally:
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)


@check("browsers.unlocked", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_unlocked(ctx):
    """A full browser of an org granted browserUnlocked runs Chromium with site isolation off, reads as Chrome to a page and
    loads no profile; a restricted one of the same org, and a full one without the grant, run it as before."""
    with browsers_on(ctx), failure_metric(ctx), wave3_granted(ctx):
        seen = []
        with wave3_granted(ctx, "browserUnlocked"):
            time.sleep(SETTLE_S)
            seen.append(_browser(ctx, "full", {}, True, True))
            seen.append(_browser(ctx, "restricted", {"cdp_access": "restricted"}, False, False))
        time.sleep(SETTLE_S)
        seen.append(_browser(ctx, "full-off", {}, False, False))
        ctx.metric("unlocked", seen)
