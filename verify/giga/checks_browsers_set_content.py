"""Browsers: Playwright's setContent on a browser created without console_events, old and new Playwright.

With console_events off (the default) the guest's CDP proxy answers a client's Runtime.enable itself
(apps/api/src/browsers/guest/cdp-proxy.cjs part 4), so the console message Playwright's setContent waits for
after document.open() is the proxy's to send, with the tag it reads from the call. Up to 1.65 Playwright
passes that tag as a value of Runtime.callFunctionOn's arguments; 1.66 writes the arguments into the code
it sends, and the proxy, which looked only for the first framing, sent nothing: setContent waited to its
timeout (#5370; Dev 2026-12-28, 3 runs each: 1.65.1 in 43-56 ms, 1.66.1 timed out at 10 s every time).
The heavy check creates a browser with the default body on a template whose proxy reads the tag from
the parsed call (a browser from an older template, as the first creates after a deploy are, is deleted
and the check waits for the new template), drives it with each pinned playwright-core (connectOverCDP, a
new page, setContent waiting for load, then for domcontentloaded), asserts each finishes within
SET_CONTENT_MAX_MS with its content in the page, and deletes the browser.
"""
import json
import os
import shutil
import ssl
import subprocess
import time

from checks_browsers import TEMPLATE_READY_S, _resolves, _template_states, browsers_on, failure_metric
from checks_browsers_console import _create
from checks_compat_browsers import sdk_dir
from core import Fail, Skip, check

# The framing before 1.66 and the one from 1.66 on (#5370).
VERSIONS = ("1.65.1", "1.66.1")
WAITS = ("load", "domcontentloaded")
# Dev: 20-73 ms each when the message is sent; without it each waits to the client's own timeout.
SET_CONTENT_MAX_MS = 5000
TIMEOUT_MS = 15000
# The guest proxy that reads the tag from the parsed call (cdp-proxy.cjs SET_CONTENT_VALUE): its regex's
# source, which the guest bundle's minifier keeps as written. An older proxy has no '^' before the tag.
_READS_PARSED = "grep -c -F -e '/^--playwright--set--content--' /run/pt-browser/cdp-proxy.js 2>/dev/null; true"

# One client's run: connectOverCDP, a new page, setContent per wait. The CDP URL comes in the env, never argv.
DRIVE = r"""
const { chromium } = require(require('path').join(process.env.GIGA_PW_DIR, 'node_modules', 'playwright-core'));
const waits = JSON.parse(process.env.GIGA_WAITS), timeout = Number(process.env.GIGA_TIMEOUT_MS);
(async () => {
  const out = {};
  const b = await chromium.connectOverCDP(process.env.GIGA_CDP_URL, { timeout: 60000 });
  try {
    const p = await b.contexts()[0].newPage();
    for (const waitUntil of waits) {
      const t = Date.now();
      try {
        await p.setContent(`<h1 id=h>giga ${waitUntil}</h1>`, { timeout, waitUntil });
        out[waitUntil] = { ms: Date.now() - t, text: await p.textContent('#h') };
      } catch (e) { out[waitUntil] = { ms: Date.now() - t, error: String(e.message).split('\n')[0].slice(0, 160) }; }
    }
    await p.close().catch(() => {});
  } finally { await b.close().catch(() => {}); }
  console.log(JSON.stringify(out));
})().catch((e) => console.log(JSON.stringify({ error: String(e.message).split('\n')[0].slice(0, 200) })));
"""


def verdict(version, out):
    """None when every wait finished in time with its content in the page, else what went wrong."""
    if not isinstance(out, dict):
        return f"playwright-core {version}: no result"
    if out.get("error"):
        return f"playwright-core {version}: {out['error']}"
    for w in WAITS:
        r = out.get(w)
        if not isinstance(r, dict):
            return f"playwright-core {version}: no result for setContent waitUntil={w}"
        if r.get("error"):
            return f"playwright-core {version}: setContent waitUntil={w} failed after {r.get('ms')} ms: {r['error']}"
        if r.get("text") != f"giga {w}":
            return f"playwright-core {version}: setContent waitUntil={w} left {str(r.get('text'))[:60]!r} in the page"
        if not isinstance(r.get("ms"), (int, float)) or r["ms"] > SET_CONTENT_MAX_MS:
            return f"playwright-core {version}: setContent waitUntil={w} took {r.get('ms')} ms, want at most {SET_CONTENT_MAX_MS}"
    return None


# Node trusts only the CA list it was built with; this runner's Python trusts the system store, where a lane
# installs its Caddy local CA (bench: /usr/local/share/ca-certificates/lane-caddy-local.crt). Without the
# system store node refused the lane's wss on every run: "unable to get local issuer certificate" (gates
# e6840d7da and c8e529d77, 2026-12-30), while the same runner's Python reached the same host.
_SYSTEM_CA_FILES = ("/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem")


def _system_ca_env(environ=None):
    """NODE_EXTRA_CA_CERTS naming the system CA bundle Python verifies with; nothing if one is set or none exists."""
    environ = os.environ if environ is None else environ
    if environ.get("NODE_EXTRA_CA_CERTS"):
        return {}
    for f in (environ.get("SSL_CERT_FILE"), ssl.get_default_verify_paths().cafile, *_SYSTEM_CA_FILES):
        if f and os.path.isfile(f):
            return {"NODE_EXTRA_CA_CERTS": f}
    return {}


def _drive(node, pw_dir, cdp_url):
    env = {**os.environ, **_system_ca_env(), "GIGA_PW_DIR": pw_dir, "GIGA_CDP_URL": cdp_url,
           "GIGA_WAITS": json.dumps(WAITS), "GIGA_TIMEOUT_MS": str(TIMEOUT_MS)}
    limit = 60 + 2 * TIMEOUT_MS * len(WAITS) / 1000
    try:
        p = subprocess.run([node, "-e", DRIVE], env=env, capture_output=True, text=True, timeout=limit)
    except subprocess.TimeoutExpired:
        return {"error": f"the client did not finish within {limit:.0f} s"}
    lines = [ln for ln in (p.stdout or "").splitlines() if ln.startswith("{")]
    try:
        return json.loads(lines[-1]) if lines else {"error": f"node exit {p.returncode}: {(p.stderr or '').strip()[-200:]}"}
    except ValueError:
        return {"error": f"unreadable output: {lines[-1][:120]}"}


def _delete(ctx, made):
    code, b, _ = ctx.req("DELETE", f"/v1/browsers/{made['id']}", timeout=120)
    if code not in (200, 404):
        raise Fail(f"delete -> {code}: {str(b)[:160]}")


def _create_current(ctx):
    """A default browser whose guest proxy reads the tag from the parsed call. Right after a deploy the first
    create starts the new template's build and is served from the previous template: that browser is deleted,
    and the check waits for a browser template to become ready that was not before (as _create_watched)."""
    ready_before = {n for n, st in _template_states(ctx).items() if st == "ready"}
    for attempt in range(2):
        made = _create(ctx, {"name": f"giga-set-content-{os.urandom(4).hex()}"})
        if ctx.exec(made["sandbox_id"], _READS_PARSED)[0].strip() not in ("", "0"):
            return made
        _delete(ctx, made)
        if attempt:
            break
        ctx.note(f"the browser runs a CDP proxy from before #5370 (browser templates: {_template_states(ctx)}); "
                 "waiting for the current template")
        end = time.monotonic() + TEMPLATE_READY_S
        while True:
            states = _template_states(ctx)
            if "building" not in states.values() and {n for n, st in states.items() if st == "ready"} - ready_before:
                break
            if time.monotonic() > end:
                raise Fail(f"no new browser template was ready within {TEMPLATE_READY_S} s (browser templates: {states})")
            time.sleep(10)
    raise Fail(f"the browser runs a CDP proxy from before #5370 on the newest template too (browser templates: {_template_states(ctx)})")


@check("browsers.set_content", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_set_content(ctx):
    """Playwright 1.65 and 1.66 setContent (load, domcontentloaded) finish on a default browser, console_events off."""
    node = shutil.which("node")
    if not node:
        raise Skip("no node on PATH to run Playwright")
    dirs = [(v, sdk_dir((f"playwright-core@{v}",), env=f"GIGA_PLAYWRIGHT_{v.replace('.', '_')}_DIR", bun_ok=True)) for v in VERSIONS]
    with browsers_on(ctx), failure_metric(ctx):
        made = _create_current(ctx)
        try:
            if made.get("console_events") is not False:
                raise Fail(f"the create's answer says console_events={made.get('console_events')!r}, want false")
            url = made.get("cdp_url") or ""
            if not url.startswith(("wss://", "ws://")):
                raise Fail(f"create returned cdp_url={url[:24]!r}")
            if not _resolves(url):
                raise Skip("the browser's preview host does not resolve from this runner")
            bad = []
            for v, d in dirs:
                out = _drive(node, d, url)
                for w in WAITS:
                    if isinstance(out.get(w), dict) and isinstance(out[w].get("ms"), (int, float)):
                        ctx.metric(f"set_content_{w}_ms_{v.replace('.', '_')}", out[w]["ms"])
                why = verdict(v, out)
                if why:
                    bad.append(why)
            if bad:
                raise Fail("; ".join(bad))
        finally:
            _delete(ctx, made)
