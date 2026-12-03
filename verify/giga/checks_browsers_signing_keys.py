"""Browsers signing with an organization's own Web Bot Auth key, as a verifier sees it.

`browsers.signing_keys` makes no sandbox. It creates a key Platinum generates and uploads one
(a random Ed25519 seed as a JWK), and asserts neither response carries a private key and each id
is its public key's RFC 7638 thumbprint (for the upload, of the public key derived here from the
seed). A non-Ed25519 key is refused with 400 unsupported_key_type. It then fetches the key's
Signature-Agent URL with no credential, as a verifier following
draft-ietf-webbotauth-httpsig-protocol-01 section 5.5 does: the directory has the directory media
type, lists both keys and only keys of this organization, and proves each with a signature over
its own authority and digest (verified here, Ed25519 in pure Python). A rotation publishes the
new key beside the old one, and both are proven. Every key it made is deleted.

`browsers.web_bot_auth_own_key` creates a browser with `web_bot_auth: {key_id}`, has its
Chromium load a page from a server in the guest, and verifies there, as a site would, that the
request was signed under that key, with that key's Signature-Agent, in the form Cloudflare's
verifier accepts (a quoted sf-string Signature-Agent covered as "signature-agent", tag
web-bot-auth, a one-minute life), and that the directory at the Signature-Agent URL lists the key.
"""
import base64
import contextlib
import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

from checks_browsers import _create_running, _operator_key, _set_flag, browsers_on, failure_metric
from core import Fail, Skip, check

DIRECTORY_TYPE = "application/http-message-signatures-directory+json"
# The directory's keys are cached per control-plane process for 15 s (signingKeys.ts); several
# processes behind one URL may each hold an older copy until then.
DIRECTORY_FRESH_S = 30

# ── Ed25519 (RFC 8032 section 6, the reference arithmetic) ────────────────────

_P = 2 ** 255 - 19
_L = 2 ** 252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_I = pow(2, (_P - 1) // 4, _P)


def _add(a, b):
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    p, q = (y1 - x1) * (y2 - x2) % _P, (y1 + x1) * (y2 + x2) % _P
    r, s = t1 * 2 * _D * t2 % _P, z1 * 2 * z2 % _P
    e, f, g, h = q - p, s - r, s + r, q + p
    return (e * f % _P, g * h % _P, f * g % _P, e * h % _P)


def _mul(n, a):
    out = (0, 1, 1, 0)
    while n > 0:
        if n & 1:
            out = _add(out, a)
        a, n = _add(a, a), n >> 1
    return out


def _x_of(y, sign):
    if y >= _P:
        return None
    x2 = (y * y - 1) * pow(_D * y * y + 1, _P - 2, _P) % _P
    if x2 == 0:
        return None if sign else 0
    x = pow(x2, (_P + 3) // 8, _P)
    if (x * x - x2) % _P:
        x = x * _I % _P
    if (x * x - x2) % _P:
        return None
    return _P - x if (x & 1) != sign else x


_GY = 4 * pow(5, _P - 2, _P) % _P
_G = (_x_of(_GY, 0), _GY, 1, _x_of(_GY, 0) * _GY % _P)


def _encode(a):
    zi = pow(a[2], _P - 2, _P)
    x, y = a[0] * zi % _P, a[1] * zi % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _decode(b):
    y = int.from_bytes(b, "little")
    sign, y = y >> 255, y & ((1 << 255) - 1)
    x = _x_of(y, sign)
    return None if x is None else (x, y, 1, x * y % _P)


def ed25519_public(seed):
    """The 32-byte public key of a 32-byte seed."""
    h = hashlib.sha512(seed).digest()
    a = (int.from_bytes(h[:32], "little") & ((1 << 254) - 8)) | (1 << 254)
    return _encode(_mul(a, _G))


def ed25519_verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    a, r = _decode(public), _decode(signature[:32])
    s = int.from_bytes(signature[32:], "little")
    if a is None or r is None or s >= _L:
        return False
    k = int.from_bytes(hashlib.sha512(signature[:32] + public + message).digest(), "little") % _L
    left, right = _mul(s, _G), _add(r, _mul(k, a))
    return (left[0] * right[2] - right[0] * left[2]) % _P == 0 and (left[1] * right[2] - right[1] * left[2]) % _P == 0


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64u(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def thumbprint(x):
    """RFC 7638 (RFC 8037 appendix A.3): the members in lexical order, no spaces."""
    return b64u(hashlib.sha256(('{"crv":"Ed25519","kty":"OKP","x":"%s"}' % x).encode()).digest())


# ── the directory, as a verifier reads it ────────────────────────────────────

def fetch_directory(url):
    """GET a directory URL as a verifier does: no credential, no redirect followed. (status, headers, body)."""
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    req = urllib.request.Request(url, headers={"User-Agent": "giga-web-bot-auth-verifier/1"})
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as r:
            return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read().decode(errors="replace")


def directory_proofs(headers, body, authority):
    """Each listed key: does a signature tagged http-message-signatures-directory, under that key,
    cover ("@authority";req "content-digest") for `authority` and this body? (draft-01 appendix B.1)"""
    keys = json.loads(body).get("keys") or []
    digest = "sha-256=:%s:" % base64.b64encode(hashlib.sha256(body.encode()).digest()).decode()
    if headers.get("content-digest") != digest:
        return [False for _ in keys]
    inputs = [s.strip() for s in headers.get("signature-input", "").split(", ") if s.strip()]
    sigs = {}
    for s in headers.get("signature", "").split(","):
        s = s.strip()
        if "=:" in s:
            sigs[s[:s.index("=")]] = base64.b64decode(s[s.index("=:") + 2:-1])
    out = []
    for k in keys:
        kid = thumbprint(k["x"])
        inp = next((i for i in inputs if f'keyid="{kid}"' in i and 'tag="http-message-signatures-directory"' in i), None)
        if not inp:
            out.append(False)
            continue
        label, params = inp[:inp.index("=")], inp[inp.index("=") + 1:]
        base = f'"@authority";req: {authority}\n"content-digest": {digest}\n"@signature-params": {params}'
        out.append(ed25519_verify(unb64u(k["x"]), base.encode(), sigs.get(label, b"")))
    return out


def _directory_listing(ctx, url, want):
    """The directory at `url` once it lists every kid in `want` (processes may hold an older copy briefly)."""
    end = time.monotonic() + DIRECTORY_FRESH_S
    while True:
        code, headers, body = fetch_directory(url)
        kids = [thumbprint(k["x"]) for k in json.loads(body).get("keys", [])] if code == 200 else []
        if code == 200 and set(want) <= set(kids):
            return headers, body, kids
        if time.monotonic() > end:
            raise Fail(f"GET {url} -> {code}, lists {kids}, want {sorted(want)} within {DIRECTORY_FRESH_S} s")
        time.sleep(2)


@contextlib.contextmanager
def _namespace_on(ctx):
    """/v1/browsers answering for the check. Signing keys need no browser, so no template wait;
    a flag this turned on is put back."""
    code, _, _ = ctx.req("GET", "/v1/browsers/signing-keys?limit=1", retry_503=False)
    key = None
    if code == 404:
        key = _operator_key(ctx)
        if not key:
            raise Skip("browsers are switched off on this target and it gives no operator credential to switch them on")
        if _set_flag(ctx, key, True):
            key = None  # it was on already (this route is missing, not switched off): nothing to put back
        end = time.monotonic() + 90
        while ctx.req("GET", "/v1/browsers/signing-keys?limit=1", retry_503=False)[0] == 404:
            if time.monotonic() > end:
                raise Fail("/v1/browsers/signing-keys still answers 404 with browsers switched on")
            time.sleep(2)
    try:
        yield
    finally:
        if key:
            _set_flag(ctx, key, False)


def _no_private_material(what, body, secrets):
    text = json.dumps(body)
    if any(s and s in text for s in secrets) or '"d":' in text or "private_key" in text:
        raise Fail(f"{what} carries private key material")


def _delete_keys(ctx, kids):
    for kid in reversed(kids):
        ctx.req("DELETE", f"/v1/browsers/signing-keys/{kid}", retry_503=False)


@check("browsers.signing_keys", "browsers", kind="correctness", cost="light", serial=True)
def browsers_signing_keys(ctx):
    """An org's own keys: generated and uploaded, never returned; the directory lists only them, proven; rotation keeps both."""
    with _namespace_on(ctx), failure_metric(ctx):
        _signing_keys(ctx)


def _signing_keys(ctx):
    tag = os.urandom(4).hex()
    made = []
    try:
        code, gen, _ = ctx.req("POST", "/v1/browsers/signing-keys", {"name": f"giga-{tag}"})
        if code != 201 or not isinstance(gen, dict):
            raise Fail(f"create a signing key -> {code}: {str(gen)[:200]}")
        made.append(gen["id"])
        _no_private_material("the created key", gen, [])
        if gen.get("source") != "generated" or gen.get("id") != thumbprint(gen["public_key"]["x"]) or gen.get("status") != "active":
            raise Fail(f"the created key reads {json.dumps(gen)[:300]}")

        seed = os.urandom(32)
        d = b64u(seed)
        code, up, _ = ctx.req("POST", "/v1/browsers/signing-keys", {"private_key": {"kty": "OKP", "crv": "Ed25519", "d": d}})
        if code != 201 or not isinstance(up, dict):
            raise Fail(f"upload a signing key -> {code}: {str(up)[:200]}")
        made.append(up["id"])
        _no_private_material("the uploaded key", up, [d])
        x = b64u(ed25519_public(seed))
        if up.get("source") != "uploaded" or up["public_key"]["x"] != x or up["id"] != thumbprint(x):
            raise Fail(f"the uploaded key is not the one sent: x={up['public_key'].get('x')!r}, want {x!r}")

        code, b, _ = ctx.req("POST", "/v1/browsers/signing-keys",
                             {"private_key": {"kty": "EC", "crv": "P-256", "d": b64u(os.urandom(32)), "x": "x", "y": "y"}}, retry_503=False)
        if code != 400 or not isinstance(b, dict) or b.get("code") != "unsupported_key_type":
            raise Fail(f"an EC key -> {code}: {str(b)[:160]}")

        code, rows, _ = ctx.req("GET", "/v1/browsers/signing-keys?limit=200")
        mine = {r["id"] for r in rows.get("rows", [])} if code == 200 and isinstance(rows, dict) else set()
        if not {gen["id"], up["id"]} <= mine:
            raise Fail(f"list -> {code}: missing a key it just made")
        for r in rows.get("rows", []):
            _no_private_material("the key list", r, [d])

        url = gen["signature_agent"]
        if up["signature_agent"] != url or gen["directory_url"] != url:
            raise Fail(f"the two hosted keys name different directories: {url!r}, {up['signature_agent']!r}")
        headers, body, kids = _directory_listing(ctx, url, [gen["id"], up["id"]])
        authority = urllib.parse.urlsplit(url).netloc
        proofs = directory_proofs(headers, body, authority)
        ctx.metric("directory", {"keys": len(kids), "proven": sum(proofs), "content_type": headers.get("content-type")})
        if headers.get("content-type") != DIRECTORY_TYPE:
            raise Fail(f"directory content-type {headers.get('content-type')!r}")
        if not set(kids) <= mine:
            raise Fail(f"the directory lists a key that is not this organization's: {sorted(set(kids) - mine)}")
        if not all(proofs):
            raise Fail(f"the directory does not prove every key it lists: {proofs}")
        for k in json.loads(body)["keys"]:
            if set(k) - {"kty", "crv", "x", "kid"}:
                raise Fail(f"a directory key carries {sorted(set(k) - {'kty', 'crv', 'x', 'kid'})}")

        code, nxt, _ = ctx.req("POST", f"/v1/browsers/signing-keys/{gen['id']}/rotate", {"overlap_seconds": 3600})
        if code != 201 or not isinstance(nxt, dict) or nxt.get("replaces") != gen["id"]:
            raise Fail(f"rotate -> {code}: {str(nxt)[:200]}")
        made.append(nxt["id"])
        code, old, _ = ctx.req("GET", f"/v1/browsers/signing-keys/{gen['id']}")
        if code != 200 or old.get("status") != "retiring" or old.get("replaced_by") != nxt["id"]:
            raise Fail(f"the rotated key reads {code}: {str(old)[:200]}")
        headers, body, kids = _directory_listing(ctx, url, [gen["id"], nxt["id"]])
        proofs = directory_proofs(headers, body, authority)
        ctx.metric("after_rotate", {"keys": len(kids), "proven": sum(proofs)})
        if not all(proofs):
            raise Fail(f"after the rotation the directory does not prove every key: {proofs}")
    finally:
        _delete_keys(ctx, made)


# Runs in the guest as root: serves one page on 127.0.0.1, opens it in the guest's Chromium, and
# checks what arrived against the directory at the request's Signature-Agent URL, fetched as it is
# (draft-01 section 5.5). Prints one JSON line.
_GUEST = r"""
const http = require('http'), crypto = require('crypto');
const PORT = 18124;
const got = new Promise((resolve) => {
  const srv = http.createServer((req, res) => { res.end('ok'); if (req.url === '/wba-own') { resolve(req.headers); srv.close(); } });
  srv.listen(PORT, '127.0.0.1', () => fetch('http://127.0.0.1:9222/json/new?http://127.0.0.1:' + PORT + '/wba-own', { method: 'PUT' }));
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
  out.tag = p.tag; out.components = comps; out.keyid = p.keyid; out.ttl_s = p.expires - p.created; out.alg = p.alg;
  out.quoted_agent = /^"https?:\/\/[^"]+"$/.test(out.signature_agent || '');
  const agent = JSON.parse(out.signature_agent);
  const dr = await fetch(agent, { redirect: 'manual' });
  out.directory_status = dr.status;
  out.directory_type = dr.headers.get('content-type');
  const keys = dr.status === 200 ? (JSON.parse(await dr.text()).keys || []) : [];
  const kidOf = (x) => crypto.createHash('sha256').update('{"crv":"Ed25519","kty":"OKP","x":"' + x + '"}').digest('base64url');
  const key = keys.find((k) => kidOf(k.x) === p.keyid);
  out.key_listed = !!key;
  if (key) {
    const base = '"@authority": 127.0.0.1:' + PORT + '\n"signature-agent": ' + out.signature_agent + '\n"@signature-params": (' + comps + ')' + rest;
    const sig = Buffer.from(/^sig1=:(.*):$/.exec(h['signature'])[1], 'base64');
    out.verifies = crypto.verify(null, Buffer.from(base), crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.x }, format: 'jwk' }), sig);
  }
})().catch((e) => { out.error = String(e && e.message || e); }).finally(() => { clearTimeout(timer); console.log(JSON.stringify(out)); process.exit(0); });
"""


@check("browsers.web_bot_auth_own_key", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_web_bot_auth_own_key(ctx):
    """A browser created with {key_id} signs its page requests under that key, in Cloudflare's form, against the directory it names."""
    with browsers_on(ctx), failure_metric(ctx):
        code, key, _ = ctx.req("POST", "/v1/browsers/signing-keys", {"name": f"giga-{os.urandom(4).hex()}"})
        if code != 201 or not isinstance(key, dict):
            raise Fail(f"create a signing key -> {code}: {str(key)[:200]}")
        try:
            _signs_with_own_key(ctx, key)
        finally:
            _delete_keys(ctx, [key["id"]])


def _signs_with_own_key(ctx, key):
    bid, sid, _ = _create_running(ctx, {"web_bot_auth": {"key_id": key["id"]}})
    try:
        code, b, _ = ctx.req("GET", f"/v1/browsers/{bid}")
        if code != 200 or b.get("web_bot_auth") is not True or b.get("web_bot_auth_key_id") != key["id"]:
            raise Fail(f"GET the browser -> {code}: web_bot_auth={b.get('web_bot_auth')!r} key={b.get('web_bot_auth_key_id')!r}")
        script = base64.b64encode(_GUEST.encode()).decode()
        raw = ctx.exec(sid, f"echo {script} | base64 -d > /tmp/giga-wba-own.js && node /tmp/giga-wba-own.js", timeout_ms=60000)[0]
        r = json.loads(raw.strip().splitlines()[-1])
        ctx.metric("site_saw", {k: r.get(k) for k in ("signed", "tag", "components", "ttl_s", "alg", "quoted_agent", "key_listed", "verifies", "directory_status")})
        if r.get("error"):
            raise Fail(f"in the guest: {r['error']}")
        if not r.get("signed"):
            raise Fail("the page's request reached the site unsigned")
        if r.get("signature_agent") != json.dumps(key["signature_agent"]) or not r.get("quoted_agent"):
            raise Fail(f"Signature-Agent {r.get('signature_agent')!r}, want the quoted {key['signature_agent']!r}")
        if r.get("components") != '"@authority" "signature-agent"' or r.get("tag") != "web-bot-auth" or r.get("ttl_s") != 60 or r.get("alg") != "ed25519":
            raise Fail(f"not in the form Cloudflare accepts: components={r.get('components')!r} tag={r.get('tag')!r} ttl={r.get('ttl_s')!r}")
        if r.get("keyid") != key["id"]:
            raise Fail(f"signed under {r.get('keyid')!r}, want the org key {key['id']!r}")
        if r.get("directory_status") != 200 or r.get("directory_type") != DIRECTORY_TYPE or not r.get("key_listed") or not r.get("verifies"):
            raise Fail(f"the directory at the Signature-Agent does not verify the signature: {r}")
    finally:
        code, b, _ = ctx.req("DELETE", f"/v1/browsers/{bid}", timeout=120)
    if code != 200:
        raise Fail(f"delete -> {code}: {str(b)[:160]}")
