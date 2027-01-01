"""Browsers with Web Bot Auth: what a site that verifies signed agents sees.

A browser created with `web_bot_auth: true` signs every http(s) request it sends (RFC 9421,
the web-bot-auth profile) under the platform's key. The check reads the public key directory,
creates such a browser, has its Chromium load a page from a server inside the guest, and
verifies there, as a site would, that the request carried a signature over its own authority
that verifies under a key the directory lists, and that the directory proves each key it lists.
It then deletes the browser and asserts its signing token is refused from then on.

Where the target has no key (the directory answers 404) it asserts the off contract: a create
asking for it is refused with web_bot_auth_unavailable and no browser is made.
"""
import base64
import json
import urllib.parse

from checks_browsers import _create_running, browsers_on, failure_metric
from core import Fail, check

DIRECTORY = "/.well-known/http-message-signatures-directory"

# Runs in the guest as root: serves one page on 127.0.0.1, opens it in the guest's Chromium (its
# DevTools port, as the CP's own probes do), and verifies what arrived against the directory the
# request's Signature-Agent names. Prints one JSON line.
_GUEST = r"""
const http = require('http'), crypto = require('crypto');
const PORT = 18123;
const got = new Promise((resolve) => {
  const srv = http.createServer((req, res) => { res.end('ok'); if (req.url === '/wba') { resolve(req.headers); srv.close(); } });
  srv.listen(PORT, '127.0.0.1', () => fetch('http://127.0.0.1:9222/json/new?http://127.0.0.1:' + PORT + '/wba', { method: 'PUT' }));
});
const out = {};
const timer = setTimeout(() => { console.log(JSON.stringify({ error: 'no request reached the page server in 30 s' })); process.exit(0); }, 30000);
(async () => {
  const h = await got;
  out.signature_agent = h['signature-agent'] || null;
  out.signed = !!(h['signature'] && h['signature-input']);
  if (!out.signed) return;
  const m = /^sig1=\((.*?)\)(.*)$/.exec(h['signature-input']);
  const comps = m[1], rest = m[2];
  const p = Object.fromEntries([...rest.matchAll(/;([a-z]+)=("([^"]*)"|\d+)/g)].map((x) => [x[1], x[3] !== undefined ? x[3] : Number(x[2])]));
  out.tag = p.tag; out.components = comps; out.ttl_s = p.expires - p.created;
  const agent = JSON.parse(out.signature_agent);
  const dr = await fetch(new URL('/.well-known/http-message-signatures-directory', agent));
  const body = await dr.text();
  out.directory_status = dr.status;
  out.directory_type = dr.headers.get('content-type');
  const keys = JSON.parse(body).keys || [];
  const pub = (x) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  const kidOf = (x) => crypto.createHash('sha256').update('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}').digest('base64url');
  const key = keys.find((k) => kidOf(k.x) === p.keyid);
  out.key_listed = !!key;
  if (key) {
    const base = '"@authority": 127.0.0.1:' + PORT + '\n"signature-agent": ' + out.signature_agent + '\n"@signature-params": (' + comps + ')' + rest;
    const sig = Buffer.from(/^sig1=:(.*):$/.exec(h['signature'])[1], 'base64');
    out.verifies = crypto.verify(null, Buffer.from(base), pub(key.x), sig);
  }
  const digest = 'sha-256=:' + crypto.createHash('sha256').update(body).digest('base64') + ':';
  out.directory_digest_ok = dr.headers.get('content-digest') === digest;
  const inputs = (dr.headers.get('signature-input') || '').split(/,\s*(?=[a-z0-9_-]+=\()/);
  const sigs = Object.fromEntries((dr.headers.get('signature') || '').split(/,\s*/).map((s) => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 2, -1)]; }));
  const authority = new URL(agent).host;
  out.directory_proofs = keys.map((k) => {
    const inp = inputs.find((i) => i.includes('keyid="' + kidOf(k.x) + '"') && i.includes('tag="http-message-signatures-directory"'));
    if (!inp) return false;
    const label = inp.slice(0, inp.indexOf('=')), params = inp.slice(inp.indexOf('=') + 1);
    const base = '"@authority";req: ' + authority + '\n"content-digest": ' + dr.headers.get('content-digest') + '\n"@signature-params": ' + params;
    return crypto.verify(null, Buffer.from(base), pub(k.x), Buffer.from(sigs[label] || '', 'base64'));
  });
})().catch((e) => { out.error = String(e && e.message || e); }).finally(() => { clearTimeout(timer); console.log(JSON.stringify(out)); process.exit(0); });
"""


@check("browsers.web_bot_auth", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_web_bot_auth(ctx):
    with browsers_on(ctx), failure_metric(ctx):
        code, _, _ = ctx.req("GET", DIRECTORY, retry_503=False)
        if code == 404:
            _off_contract(ctx)
            return
        if code != 200:
            raise Fail(f"GET {DIRECTORY} -> {code}")
        _signed(ctx)


def _off_contract(ctx):
    ctx.metric("configured", False)
    code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-wba-off", "web_bot_auth": True}, timeout=60, retry_503=False)
    if isinstance(b, dict) and b.get("sandbox_id"):
        ctx.adopt(b["sandbox_id"])
    if isinstance(b, dict) and b.get("id"):
        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
    if code != 400 or not isinstance(b, dict) or b.get("code") != "web_bot_auth_unavailable":
        raise Fail(f"with no key, a create asking for web_bot_auth -> {code}: {str(b)[:160]}")


def _signed(ctx):
    ctx.metric("configured", True)
    bid, sid, _ = _create_running(ctx, {"web_bot_auth": True})
    try:
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or b.get("web_bot_auth") is not True:
            raise Fail(f"GET the browser -> {code}: web_bot_auth={b.get('web_bot_auth') if isinstance(b, dict) else b!r}")
        script = base64.b64encode(_GUEST.encode()).decode()
        raw = ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-wba.js && node /tmp/giga-wba.js", timeout_ms=60000)[0]
        r = json.loads(raw.strip().splitlines()[-1])
        ctx.metric("site_saw", {k: r.get(k) for k in ("signed", "tag", "components", "ttl_s", "key_listed", "verifies", "directory_digest_ok", "directory_proofs")})
        if r.get("error"):
            raise Fail(f"in the guest: {r['error']}")
        if not r.get("signed"):
            raise Fail("the page's request reached the site unsigned")
        if r.get("tag") != "web-bot-auth" or '"@authority"' not in (r.get("components") or ""):
            raise Fail(f"signature is not in the web-bot-auth profile: tag={r.get('tag')!r} components={r.get('components')!r}")
        api = urllib.parse.urlparse(ctx.t.api)
        want_agent = json.dumps(f"{api.scheme}://{api.netloc}")
        if r.get("signature_agent") != want_agent:
            raise Fail(f"Signature-Agent {r.get('signature_agent')!r}, want {want_agent}")
        if r.get("directory_type") != "application/http-message-signatures-directory+json":
            raise Fail(f"directory content-type {r.get('directory_type')!r}")
        if not r.get("key_listed") or not r.get("verifies"):
            raise Fail(f"the signature does not verify under a listed key (listed={r.get('key_listed')}, verifies={r.get('verifies')})")
        if not r.get("directory_digest_ok") or not r.get("directory_proofs") or not all(r["directory_proofs"]):
            raise Fail(f"the directory does not prove its keys (digest ok={r.get('directory_digest_ok')}, proofs={r.get('directory_proofs')})")
        token = json.loads(ctx.exec(sid, "cat /var/lib/platinum-wba/config.json")[0])["token"]
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
    code, _, _ = ctx.req("POST", "/v1/web-bot-auth/sign", {"authority": "example.com"}, retry_503=False,
                         headers={"Authorization": f"Bearer {token}"})
    if code != 401:
        raise Fail(f"a deleted browser's signing token -> {code}, want 401")
