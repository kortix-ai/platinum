"""The cloud-browser compat layers driven by the OFFICIAL vendor SDKs, changed in nothing but base URL and the key,
with Playwright connecting through the URL each SDK returns.

compat.browserbase_steel_sdk (/compat/browserbase, /compat/steel; verify/compat/browsers_ts.mjs): create, connect and
navigate, the live view and its pages, a reconnect through retrieve(), a context that carries a cookie into the next
session, release, and a refused field answered by name.

compat.kernel_browseruse_hyperbrowser_anchor_sdk (/compat/kernel, /compat/browser-use, /compat/hyperbrowser,
/compat/anchor; verify/compat/browsers_more_ts.mjs): per vendor, create, connect and navigate, a fresh URL on a read,
live view or pages, end, a refused field answered in the vendor's own error shape, and (Kernel, Anchor) a profile that
carries a cookie into the next session.

The SDKs are the published packages, pinned (PACKAGES, MORE_PACKAGES). GIGA_COMPAT_BROWSERS_DIR (and
GIGA_COMPAT_BROWSERS_MORE_DIR for the second check) names a directory that holds them in node_modules (read-only to the
check); without one they are installed once with npm into ~/.cache/giga-compat-browsers/.
The flow is copied into a private temp directory whose node_modules links there. No node or npm, or an install that
fails: Skip, naming why. GIGA_COMPAT_BROWSERS_PROXY=<country> runs every session on the managed residential proxy.

Browsers and both compat flags are switched on for the check with the target's operator credential where they are off
(checks_browsers.browsers_on), and put back after.
"""
from __future__ import annotations

import contextlib
import os
import shutil
import subprocess
import tempfile
import time
from urllib.parse import quote

from checks_browsers import _operator_key, browsers_on
from core import Fail, Skip, check

HERE = os.path.dirname(os.path.abspath(__file__))
FLOW = os.path.join(HERE, "..", "compat", "browsers_ts.mjs")
PACKAGES = ("@browserbasehq/sdk@2.30.0", "steel-sdk@0.24.0", "playwright-core@1.65.1")
FLAGS = ("flags.compat_browserbase_enabled", "flags.compat_steel_enabled")
PROBES = {"flags.compat_browserbase_enabled": "/compat/browserbase/v1/sessions", "flags.compat_steel_enabled": "/compat/steel/v1/sessions"}
FLAG_OPEN_S = 90
FLOW_TIMEOUT_S = 900

MORE_FLOW = os.path.join(HERE, "..", "compat", "browsers_more_ts.mjs")
MORE_PACKAGES = ("@onkernel/sdk@0.159.0", "browser-use-sdk@3.12.1", "@hyperbrowser/sdk@1.6.0", "anchorbrowser@1.0.0",
                 "playwright-core@1.65.1")
MORE_PROBES = {
    "flags.compat_kernel_enabled": "/compat/kernel/browsers",
    "flags.compat_browser_use_enabled": "/compat/browser-use/api/v4/browsers",
    "flags.compat_hyperbrowser_enabled": "/compat/hyperbrowser/api/sessions",
    "flags.compat_anchor_enabled": "/compat/anchor/v1/sessions",
}
MORE_FLAGS = tuple(MORE_PROBES)
MORE_MIN_ROWS = 22


def sdk_dir(packages=PACKAGES, env="GIGA_COMPAT_BROWSERS_DIR", bun_ok=False) -> str:
    """A directory with the pinned SDKs in node_modules: the directory `env` names, else a cache keyed by the pins.

    The cache installs with npm. With bun_ok, a runner without npm installs with bun instead: the bench's load
    lane has node and bun but no npm, and browsers.set_content (a feature's check) skipped there, which fails
    the gate (gate 011ec326c, 2026-12-28). Only a caller that asks gets bun, so the checks that skip there today
    keep skipping."""
    given = os.environ.get(env)
    if given:
        if not all(os.path.isdir(os.path.join(given, "node_modules", p.rsplit("@", 1)[0])) for p in packages):
            raise Skip(f"{env}={given} lacks one of {', '.join(packages)}")
        return given
    d = os.path.expanduser(os.path.join("~/.cache/giga-compat-browsers", "-".join(p.replace("/", "_") for p in packages)))
    if all(os.path.isdir(os.path.join(d, "node_modules", p.rsplit("@", 1)[0])) for p in packages):
        return d
    npm = shutil.which("npm")
    bun = shutil.which("bun") if bun_ok and not npm else None
    if not npm and not bun:
        raise Skip(("no npm or bun" if bun_ok else "no npm") + " on PATH to install " + ", ".join(packages))
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "package.json"), "w") as f:
        f.write('{"private":true,"type":"module"}\n')
    cmd = [npm, "install", "--no-audit", "--no-fund", "--silent", *packages] if npm else [bun, "add", "--exact", *packages]
    p = subprocess.run(cmd, cwd=d, capture_output=True, text=True, timeout=300)
    tool = "npm install" if npm else "bun add"
    if p.returncode != 0:
        raise Skip(f"{tool} {' '.join(packages)} failed: {(p.stderr or p.stdout).strip()[-300:]}")
    missing = [x for x in packages if not os.path.isdir(os.path.join(d, "node_modules", x.rsplit("@", 1)[0]))]
    if missing:
        raise Skip(f"{tool} left out {', '.join(missing)} in {d}")
    return d


def parse_flow(stdout: str) -> dict:
    """The flow's rows: PASS/FAIL lines, the sessions and profiles it made, its timings."""
    out = {"passed": [], "failed": [], "created": [], "profiles": [], "anchor_profiles": [], "times": {}}
    for line in stdout.splitlines():
        if line.startswith("PASS  "):
            out["passed"].append(line[6:])
        elif line.startswith("FAIL  "):
            out["failed"].append(line[6:])
        elif line.startswith("CREATED "):
            out["created"].append(line.split()[1])
        elif line.startswith("PROFILE "):
            out["profiles"].append(line.split()[1])
        elif line.startswith("ANCHOR_PROFILE "):
            out["anchor_profiles"].append(line.split(None, 1)[1].strip())
        elif line.startswith("TIME "):
            parts = line.split()
            if len(parts) == 3:
                try:
                    out["times"][parts[1]] = int(parts[2])
                except ValueError:
                    pass
    return out


def _set_config(ctx, key, flag, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{flag}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{flag} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


@contextlib.contextmanager
def compat_on(ctx, probes=None):
    """The compat flags on for the check (each probed by its own list route), and back to how they were after."""
    probes = PROBES if probes is None else probes
    restore = {}
    key = None
    try:
        for flag, probe in probes.items():
            code, _, _ = ctx.req("GET", probe, retry_503=False, headers={"Authorization": f"Bearer {ctx.t.key}"})
            if code != 404:
                continue
            key = key or _operator_key(ctx)
            if not key:
                raise Skip(f"{flag} is off on this target and it gives no operator credential (meta.admin_key_file)")
            old = _set_config(ctx, key, flag, True)
            restore[flag] = bool(old) if isinstance(old, bool) else False
            ctx.note(f"{flag} switched on for this check (was {old!r})")
            end = time.monotonic() + FLAG_OPEN_S
            while ctx.req("GET", probe, retry_503=False, headers={"Authorization": f"Bearer {ctx.t.key}"})[0] == 404:
                if time.monotonic() > end:
                    raise Fail(f"{flag} is on but {probe} still answers 404 after {FLAG_OPEN_S} s")
                time.sleep(2)
        yield
    finally:
        for flag, was in restore.items():
            if was is False:
                _set_config(ctx, key, flag, False)


@check("compat.browserbase_steel_sdk", "compat", kind="correctness", cost="heavy", serial=True)
def browserbase_steel_sdk(ctx):
    """The official Browserbase and Steel SDKs against /compat/<vendor>: create, Playwright through the returned CDP
    URL, live view and pages, reconnect, a context carrying a cookie into the next session, release, a refused field."""
    node = shutil.which("node")
    if not node:
        raise Skip("no node on PATH")
    d = sdk_dir()
    ctx.reserve(4)
    with browsers_on(ctx), compat_on(ctx), tempfile.TemporaryDirectory(prefix="giga-compat-browsers-") as run_dir:
        os.symlink(os.path.join(d, "node_modules"), os.path.join(run_dir, "node_modules"))
        flow = os.path.join(run_dir, "browsers_ts.mjs")
        shutil.copyfile(FLOW, flow)
        env = {**os.environ, "PT_TOKEN": ctx.t.key, "PT_API_URL": ctx.t.api}
        if os.environ.get("GIGA_COMPAT_BROWSERS_PROXY"):
            env["PT_PROXY_COUNTRY"] = os.environ["GIGA_COMPAT_BROWSERS_PROXY"]
        stdout, rc = "", None
        try:
            p = subprocess.run([node, flow], env=env, capture_output=True, text=True, timeout=FLOW_TIMEOUT_S, cwd=run_dir)
            stdout, rc = p.stdout, p.returncode
            tail = (p.stderr or "").strip().splitlines()[-3:]
        except subprocess.TimeoutExpired as e:
            stdout = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
            tail = [f"the flow ran past {FLOW_TIMEOUT_S} s"]
        r = parse_flow(stdout)
        # Whatever the flow made and did not end: deleted natively (a repeat delete is a no-op).
        for bid in r["created"]:
            ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)
        for pid in r["profiles"]:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}", retry_503=False)
    for name, v in r["times"].items():
        ctx.time(name, v)
    ctx.metric("compat_browsers_rows_passed", len(r["passed"]))
    if r["failed"] or rc != 0:
        detail = "; ".join(r["failed"]) or " | ".join(tail)
        raise Fail(f"{len(r['failed'])} of {len(r['passed']) + len(r['failed'])} rows failed (exit {rc}): {detail[:600]}")
    if len(r["passed"]) < 15:
        raise Fail(f"only {len(r['passed'])} rows ran; the flow stopped early: {' | '.join(tail)[:300]}")
    ctx.note(f"{len(r['passed'])} rows passed; {len(r['created'])} sessions made")


@check("compat.kernel_browseruse_hyperbrowser_anchor_sdk", "compat", kind="correctness", cost="heavy", serial=True)
def kernel_browseruse_hyperbrowser_anchor_sdk(ctx):
    """The official Kernel, Browser Use, Hyperbrowser and Anchor SDKs against /compat/<vendor>: create, Playwright
    through the returned CDP URL, a fresh URL on a read, live view or pages, end, a refused field in the vendor's error
    shape, and a profile carrying a cookie into the next session (Kernel, Anchor)."""
    node = shutil.which("node")
    if not node:
        raise Skip("no node on PATH")
    d = sdk_dir(MORE_PACKAGES, "GIGA_COMPAT_BROWSERS_MORE_DIR")
    ctx.reserve(4)
    with browsers_on(ctx), compat_on(ctx, MORE_PROBES), tempfile.TemporaryDirectory(prefix="giga-compat-browsers-more-") as run_dir:
        os.symlink(os.path.join(d, "node_modules"), os.path.join(run_dir, "node_modules"))
        flow = os.path.join(run_dir, "browsers_more_ts.mjs")
        shutil.copyfile(MORE_FLOW, flow)
        env = {**os.environ, "PT_TOKEN": ctx.t.key, "PT_API_URL": ctx.t.api}
        if os.environ.get("GIGA_COMPAT_BROWSERS_PROXY"):
            env["PT_PROXY_COUNTRY"] = os.environ["GIGA_COMPAT_BROWSERS_PROXY"]
        stdout, rc = "", None
        try:
            p = subprocess.run([node, flow], env=env, capture_output=True, text=True, timeout=FLOW_TIMEOUT_S, cwd=run_dir)
            stdout, rc = p.stdout, p.returncode
            tail = (p.stderr or "").strip().splitlines()[-3:]
        except subprocess.TimeoutExpired as e:
            stdout = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
            tail = [f"the flow ran past {FLOW_TIMEOUT_S} s"]
        r = parse_flow(stdout)
        # Whatever the flow made and did not end: deleted natively (a repeat delete is a no-op); an Anchor profile
        # made by name, through Anchor's own route.
        for bid in r["created"]:
            ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)
        for pid in r["profiles"]:
            ctx.req("DELETE", f"/v1/browsers/profiles/{pid}", retry_503=False)
        for name in r["anchor_profiles"]:
            ctx.req("DELETE", f"/compat/anchor/v1/profiles/{quote(name, safe='')}", retry_503=False, headers={"anchor-api-key": ctx.t.key})
    for name, v in r["times"].items():
        ctx.time(name, v)
    ctx.metric("compat_browsers_more_rows_passed", len(r["passed"]))
    if r["failed"] or rc != 0:
        detail = "; ".join(r["failed"]) or " | ".join(tail)
        raise Fail(f"{len(r['failed'])} of {len(r['passed']) + len(r['failed'])} rows failed (exit {rc}): {detail[:600]}")
    if len(r["passed"]) < MORE_MIN_ROWS:
        raise Fail(f"only {len(r['passed'])} rows ran; the flow stopped early: {' | '.join(tail)[:300]}")
    ctx.note(f"{len(r['passed'])} rows passed; {len(r['created'])} sessions made")


def _vendor(key):
    """The headers each vendor's SDK sends its API key in (compat/browsers/<vendor>/router.ts tokenHeaders)."""
    return {"browserbase": {"X-BB-API-Key": key}, "steel": {"steel-api-key": key}}


@check("compat.browserbase_steel_contract", "compat", kind="correctness", cost="light", serial=True)
def browserbase_steel_contract(ctx):
    """The Browserbase and Steel compat surfaces answer as their SDKs expect, and no browser is made: a context's round
    trip (create, retrieve, delete) through /compat/browserbase, both session lists, an unsupported create field refused
    by name before anything is made, and a wrong key refused with 401 in the vendor's own header."""
    made = []

    def call(vendor, method, path, body=None, key=None):
        code, b, _ = ctx.req(method, f"/compat/{vendor}{path}", body, retry_503=False,
                             headers=_vendor(key or ctx.t.key)[vendor])
        if method == "POST" and path == "/v1/sessions" and code in (200, 201) and isinstance(b, dict) and b.get("id"):
            made.append(b["id"])
        return code, b

    # Both may switch a global flag on for the check (and back), so the check is serial; it starts no browser, so it
    # does not wait for a browser template.
    with browsers_on(ctx, template=False), compat_on(ctx):
        try:
            code, b = call("browserbase", "POST", "/v1/contexts", {"name": f"giga-compat-{os.urandom(4).hex()}"})
            pid = b.get("id") if isinstance(b, dict) else None
            if code != 201 or not str(pid or "").startswith("bpf_"):
                raise Fail(f"browserbase POST /v1/contexts -> {code}: {str(b)[:200]}")
            try:
                code, got = call("browserbase", "GET", f"/v1/contexts/{pid}")
                if code != 200 or not isinstance(got, dict) or got.get("id") != pid:
                    raise Fail(f"browserbase GET /v1/contexts/{pid} -> {code}: {str(got)[:200]}")
            finally:
                code, _ = call("browserbase", "DELETE", f"/v1/contexts/{pid}")
                if code != 204:
                    raise Fail(f"browserbase DELETE /v1/contexts/{pid} -> {code}")
            code, gone = call("browserbase", "GET", f"/v1/contexts/{pid}")
            if code != 404:
                raise Fail(f"a deleted context still reads: GET /v1/contexts/{pid} -> {code}: {str(gone)[:160]}")
            code, lst = call("browserbase", "GET", "/v1/sessions")
            if code != 200 or not isinstance(lst, list):
                raise Fail(f"browserbase GET /v1/sessions -> {code}: {str(lst)[:200]}")
            code, lst = call("steel", "GET", "/v1/sessions")
            if code != 200 or not isinstance(lst, dict) or not isinstance(lst.get("sessions"), list):
                raise Fail(f"steel GET /v1/sessions -> {code}: {str(lst)[:200]}")
            # Refused by name, before a browser is made (map.ts createBody).
            code, err = call("browserbase", "POST", "/v1/sessions", {"browserSettings": {"blockAds": True}})
            if code != 400 or "browserSettings.blockAds" not in str(err):
                raise Fail(f"browserbase blockAds -> {code}, not a 400 naming browserSettings.blockAds: {str(err)[:200]}")
            code, err = call("steel", "POST", "/v1/sessions", {"userAgent": "giga"})
            if code != 400 or "userAgent" not in str(err):
                raise Fail(f"steel userAgent -> {code}, not a 400 naming userAgent: {str(err)[:200]}")
            for vendor in ("browserbase", "steel"):
                code, err = call(vendor, "GET", "/v1/sessions", key="pt_live_gigawrongkey_" + os.urandom(8).hex())
                if code != 401:
                    raise Fail(f"{vendor} with a wrong key in its own header -> {code}, not 401: {str(err)[:160]}")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)
    if made:
        raise Fail(f"a refused create made a browser: {made}")
    ctx.note("context round trip, both session lists, two refusals by name and two wrong keys answered as the SDKs expect")


# The four newer vendors, each as its own SDK sends: how it carries the key, its list route and what the list
# answers with, and one create its SDK would refuse by name (the status and the word the refusal must carry).
_MORE = (
    ("kernel", lambda k: {"Authorization": f"Bearer {k}"}, "/compat/kernel/browsers", lambda b: isinstance(b, list),
     "/compat/kernel/browsers", {"viewport": {"width": 1280, "height": 800, "refresh_rate": 60}}, 400, "viewport.refresh_rate"),
    ("browser-use", lambda k: {"X-Browser-Use-API-Key": k}, "/compat/browser-use/api/v4/browsers",
     lambda b: isinstance(b, dict) and isinstance(b.get("items"), list),
     "/compat/browser-use/api/v4/browsers", {"proxyCountryCode": "zz9"}, 422, "proxyCountryCode"),
    ("hyperbrowser", lambda k: {"x-api-key": k}, "/compat/hyperbrowser/api/sessions",
     lambda b: isinstance(b, dict) and isinstance(b.get("sessions"), list),
     "/compat/hyperbrowser/api/session", {"device": ["mobile"]}, 400, "device"),
    ("anchor", lambda k: {"anchor-api-key": k}, "/compat/anchor/v1/sessions",
     lambda b: isinstance(b, dict) and isinstance(b.get("data", {}).get("sessions"), list),
     "/compat/anchor/v1/sessions", {"browser": {"adblock": {"active": True}}}, 400, "browser.adblock.active"),
)


@check("compat.kernel_browseruse_hyperbrowser_anchor_contract", "compat", kind="correctness", cost="light", serial=True)
def kernel_browseruse_hyperbrowser_anchor_contract(ctx):
    """The Kernel, Browser Use, Hyperbrowser and Anchor compat surfaces answer as their SDKs expect, and no browser is
    made: each vendor's list route with its own key header, an unsupported create field refused by name before anything
    is made, and a wrong key refused with 401 in the vendor's own error shape."""
    made = []

    def call(path, method="GET", body=None, headers=None):
        code, b, _ = ctx.req(method, path, body, retry_503=False, headers=headers)
        if method == "POST" and code in (200, 201) and isinstance(b, dict):
            inner = b.get("data") if isinstance(b.get("data"), dict) else b
            made.append(inner.get("session_id") or inner.get("id"))
        return code, b

    with browsers_on(ctx, template=False), compat_on(ctx, MORE_PROBES):
        try:
            for vendor, hdr, list_path, is_list, create_path, bad_body, bad_status, bad_word in _MORE:
                code, b = call(list_path, headers=hdr(ctx.t.key))
                if code != 200 or not is_list(b):
                    raise Fail(f"{vendor} GET {list_path} -> {code}: {str(b)[:200]}")
                code, err = call(create_path, "POST", bad_body, hdr(ctx.t.key))
                if code != bad_status or bad_word not in str(err):
                    raise Fail(f"{vendor} create with an unsupported field -> {code}, not a {bad_status} naming {bad_word}: {str(err)[:200]}")
                code, err = call(list_path, headers=hdr("pt_live_gigawrongkey_" + os.urandom(8).hex()))
                if code != 401:
                    raise Fail(f"{vendor} with a wrong key in its own header -> {code}, not 401: {str(err)[:160]}")
        finally:
            for bid in made:
                ctx.req("DELETE", f"/v1/browsers/{bid}", retry_503=False)
    if made:
        raise Fail(f"a refused create made a browser: {made}")
    ctx.note("four vendors: the list with the vendor's own key header, one refusal by name each and one wrong key each answered as the SDKs expect")
