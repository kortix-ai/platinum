"""Browser extensions: an organization's extension store and a browser created with `extensions`.

browsers.extensions walks what a caller does (apps/api/src/browsers/extensions.ts):

- Uploads a manifest_version 3 extension (a zip built here) whose content script marks every page with
  its chrome.runtime.id, and reads it back from the store.
- The upload's refusals: manifest_version 2 (extension_invalid), a dangerous permission not allowed by
  name (extension_permission_refused), and an archive over 10 MiB (413 payload_too_large).
- A restricted browser refuses an extension with the cookies or declarativeNetRequest permission, or a
  content script in an isolated world (the probe's), with extension_not_allowed before anything is made;
  a content script in the page's own world (world MAIN) is no blocker.
- A browser created with the probe extension reads it back, and in its guest Chromium runs the content
  script on a public page under the chrome_id the store reported.
- A browser created without extensions has none of it: no extension folder, no extension policy, no
  --load-extension in Chromium's command line.
"""
import io
import json
import os
import zipfile

from core import Fail, check
from checks_browsers import browsers_on, failure_metric, _chromium_pid_cmd

EXT_ROOT = "/var/lib/pt-browser-ext"
EXT_POLICY = "/etc/opt/chrome_for_testing/policies/managed/pt-x-extensions.json"
PAGE = "https://example.com/"

# In the browser's guest: Chromium's own DevTools port, a new tab on PAGE, the content script's mark.
_PROBE_JS = r'''
(async () => {
  const t = await (await fetch('http://127.0.0.1:9222/json/new?' + encodeURIComponent(process.argv[2]), { method: 'PUT' })).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pend = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } };
  const ev = (e) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, returnByValue: true } })); });
  let out = null;
  for (let i = 0; i < 100 && !out; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const v = (await ev("document.readyState === 'complete' ? ({ mark: document.documentElement.getAttribute('data-pt-ext'), runtime: typeof (window.chrome && window.chrome.runtime) }) : null")).result?.result?.value;
    if (v) out = v;
  }
  console.log(JSON.stringify(out || { error: 'the page did not load' })); process.exit(0);
})().catch((e) => { console.log(JSON.stringify({ error: String(e) })); process.exit(0); });
'''


def _zip(manifest, files=None):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps(manifest))
        for name, data in (files or {}).items():
            z.writestr(name, data)
    return buf.getvalue()


def _probe(**over):
    m = {"manifest_version": 3, "name": "giga-ext-probe", "version": "1.0.0",
         "content_scripts": [{"matches": ["https://*/*", "http://*/*"], "js": ["cs.js"], "run_at": "document_start"}]}
    m.update(over)
    return _zip(m, {"cs.js": "document.documentElement.setAttribute('data-pt-ext', chrome.runtime.id);"})


def _upload(ctx, data, query=""):
    return ctx.req("POST", f"/v1/browsers/extensions{query}", timeout=120, retry_503=False, data=data,
                   headers={"Content-Type": "application/zip"})


@check("browsers.extensions", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_extensions(ctx):
    """Extensions: uploaded and checked, refused where they could export cookies, loaded into a browser, absent from one without."""
    with browsers_on(ctx), failure_metric(ctx):
        _extensions(ctx)


def _extensions(ctx):
    made = []
    try:
        code, ext, _ = _upload(ctx, _probe(), "?name=giga-probe")
        if code != 201 or not isinstance(ext, dict) or not str(ext.get("id", "")).startswith("bex_"):
            raise Fail(f"upload of a manifest_version 3 zip -> {code}: {str(ext)[:200]}")
        made.append(ext["id"])
        blockers = ext.get("restricted_blockers") or []
        if (ext.get("name"), ext.get("version")) != ("giga-probe", "1.0.0") or len(blockers) != 1 \
                or not str(blockers[0]).startswith("content_scripts[0] runs in an isolated world"):
            raise Fail(f"the stored extension reads {ext}")
        code, one, _ = ctx.req("GET", f"/v1/browsers/extensions/{ext['id']}")
        if code != 200 or one.get("chrome_id") != ext.get("chrome_id"):
            raise Fail(f"GET the extension -> {code}: {str(one)[:200]}")

        # The upload's refusals.
        for data, query, want in ((_probe(manifest_version=2), "", (400, "extension_invalid")),
                                  (_probe(permissions=["debugger"]), "", (400, "extension_permission_refused")),
                                  (os.urandom(10 * 1024 * 1024 + 1), "", (413, "payload_too_large"))):
            code, b, _ = _upload(ctx, data, query)
            if (code, (b or {}).get("code") if isinstance(b, dict) else None) != want:
                raise Fail(f"an upload that should be {want} -> {code}: {str(b)[:200]}")

        # A restricted browser takes only extensions whose permissions are on its allowlist: cookies
        # and declarativeNetRequest (whose rules can match Set-Cookie values) are refused before
        # anything is made.
        main_world = {"content_scripts": [{"matches": ["https://*/*"], "js": ["cs.js"], "world": "MAIN"}]}
        for what, over in (("cookies", {"permissions": ["cookies"], **main_world}),
                           ("declarativeNetRequest", {"permissions": ["declarativeNetRequest"], **main_world}),
                           ("isolated content script", None)):
            if over is None:
                risky = ext
            else:
                code, risky, _ = _upload(ctx, _probe(**over))
                if code != 201:
                    raise Fail(f"upload of a {what} extension -> {code}: {str(risky)[:200]}")
                made.append(risky["id"])
            if not risky.get("restricted_blockers"):
                raise Fail(f"a {what} extension lists no restricted_blockers")
            code, b, _ = ctx.req("POST", "/v1/browsers", {"extensions": [risky["id"]], "cdp_access": "restricted"}, timeout=120, retry_503=False)
            if (code, b.get("code")) != (400, "extension_not_allowed"):
                raise Fail(f"a restricted browser with a {what} extension -> {code}: {str(b)[:200]}")
        code, main, _ = _upload(ctx, _probe(**main_world))
        if code != 201:
            raise Fail(f"upload of a MAIN-world extension -> {code}: {str(main)[:200]}")
        made.append(main["id"])
        if main.get("restricted_blockers") != []:
            raise Fail(f"a MAIN-world extension lists restricted_blockers {main.get('restricted_blockers')}")

        # A browser with the probe: read back, and the content script runs on a page under chrome_id.
        ctx.reserve()
        code, br, ms = ctx.req("POST", "/v1/browsers", {"name": "giga-ext", "extensions": [ext["id"]]}, timeout=300, retry_503=False)
        if code != 201 or br.get("status") != "running":
            raise Fail(f"create with an extension -> {code}: {str(br)[:200]}")
        try:
            ctx.adopt(br["sandbox_id"])
            ctx.time("browser_create_with_extension", ms)
            want = [{"id": ext["id"], "name": "giga-probe", "version": "1.0.0", "chrome_id": ext["chrome_id"]}]
            if br.get("extensions") != want:
                raise Fail(f"the browser's extensions read {br.get('extensions')}, wanted {want}")
            out, _, _ = ctx.exec(br["sandbox_id"], f"cat > /tmp/pt-ext-probe.js <<'EOF'\n{_PROBE_JS}\nEOF\nnode /tmp/pt-ext-probe.js '{PAGE}'",
                                 timeout_ms=60000, check_rc=False)
            try:
                seen = json.loads(out.strip().splitlines()[-1])
            except (ValueError, IndexError):
                raise Fail(f"the in-guest probe printed {out[-200:]!r}")
            ctx.metric("extension_page", seen)
            if seen.get("mark") != ext["chrome_id"]:
                raise Fail(f"the content script did not mark {PAGE} with {ext['chrome_id']}: {seen}")
            if seen.get("runtime") != "undefined":
                raise Fail(f"the page's own world sees chrome.runtime ({seen.get('runtime')})")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{br['id']}", timeout=120)

        # Without extensions: nothing of them in the guest.
        ctx.reserve()
        code, plain, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-ext-none"}, timeout=300, retry_503=False)
        if code != 201:
            raise Fail(f"create without extensions -> {code}: {str(plain)[:200]}")
        try:
            ctx.adopt(plain["sandbox_id"])
            if "extensions" in plain:
                raise Fail(f"a browser without extensions reads extensions={plain['extensions']}")
            pid = (ctx.exec(plain["sandbox_id"], _chromium_pid_cmd(), check_rc=False)[0].split() or [""])[0]
            cmd = ctx.exec(plain["sandbox_id"], f"tr '\\0' ' ' </proc/{pid}/cmdline" if pid.isdigit() else "true", check_rc=False)[0]
            left = ctx.exec(plain["sandbox_id"], f"test -e {EXT_ROOT} && echo dir; test -e {EXT_POLICY} && echo policy; true", check_rc=False)[0].split()
            if left or "--load-extension" in cmd:
                raise Fail(f"a browser without extensions has {left or ''} {'--load-extension' if '--load-extension' in cmd else ''}")
        finally:
            ctx.req("DELETE", f"/v1/browsers/{plain['id']}", timeout=120)
    finally:
        for eid in made:
            ctx.req("DELETE", f"/v1/browsers/extensions/{eid}", timeout=60)
