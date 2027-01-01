"""The control plane's own public surface: the manifest (GET /), liveness and DB-writability
probes, the status page and its feed, the OpenAPI document, the admin-only Prometheus
endpoint, the host-install bundle's bootstrap-token gate, and the OAuth login/consent screens
an agent's browser lands on. Each check asserts the contract its handler documents
(apps/api/src/server.ts, status.ts, hostBootstrapAuth.ts, oauth.ts), never just a 200.

Prod checks read endpoints with no key, the target's key, an operator key, or a junk
credential. The automation-policy and raw-header checks also record bounded, owned
synthetic User-Agents. The two checks marked mutating() (minting a host bootstrap token
and POSTing OAuth forms) Skip on prod. No check prints a credential, a minted token,
unrelated clients' raw headers, or the body of /metrics (it names hosts and their IPs).

Every request goes through _http(), which records it in ctx.calls so `giga.py coverage`
sees it, and never follows a redirect: where an answer sends the browser is part of it.
"""
from __future__ import annotations

import io
import json
import os
import re
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import core
from checks_deep_account import mutating
from core import Fail, Skip, check

LEVELS = ("operational", "degraded", "partial_outage", "major_outage")    # status.ts Level, best first
BANNER = {"operational": "All systems operational", "degraded": "Degraded performance",
          "partial_outage": "Partial outage", "major_outage": "Major outage"}
METRICS_REFUSAL = "# /metrics requires the admin token"
BOOTSTRAP_DENIED = "forbidden: valid host bootstrap token required"   # hostBootstrapAuth.BOOTSTRAP_DENIED
OAUTH_INVALID = "Invalid or expired authorization request."
# What a leaked credential looks like in a body: an API key, a host bootstrap token, an
# OAuth access/refresh token or authorization code handed to the caller.
SECRET_SHAPES = re.compile(rb"pt_live_[A-Za-z0-9]{8,}|htok_[A-Za-z0-9]{8,}|\"(access|refresh|id)_token\"\s*:")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):  # noqa: D401 — answer the 3xx itself, do not chase it
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _http(ctx, method, path, key=None, data=None, headers=None, timeout=60, stream=False):
    """(status, {header: value} lower-cased, body bytes) as a client sees it. key=None sends the
    target's key, key=False none, any other string that key. A 429 (the org's rate limit, never
    the contract here) is retried like core's client, its back-off kept out of timings.
    stream=True returns the open response instead of the body (caller reads and closes it)."""
    h = {"User-Agent": "giga-eval/1", **(headers or {})}
    if key is not False:
        h["Authorization"] = f"Bearer {key or ctx.t.key}"
    for attempt in range(6):
        req = urllib.request.Request(ctx.t.api + path, data=data, method=method, headers=h)
        t0 = time.perf_counter()
        try:
            resp = _OPENER.open(req, timeout=timeout)
            code = resp.status
        except urllib.error.HTTPError as e:
            resp, code = e, e.code
        except Exception as e:  # noqa: BLE001 — a connection failure is an answer too
            ctx.calls.append((method.upper(), path.split("?")[0], 0))
            return 0, {}, str(e).encode()[:300]
        hdrs = {k.lower(): v for k, v in resp.headers.items()}
        hdrs["set-cookie"] = "; ".join(resp.headers.get_all("Set-Cookie") or [])
        if code == 429 and attempt < 5:
            with resp:
                resp.read()
            pause = min(10.0, 1.5 * (attempt + 1))
            response_ms = (time.perf_counter() - t0) * 1000.0
            wait_started = time.perf_counter()
            try:
                time.sleep(pause)
            finally:
                core._record_rate_limit(ctx, response_ms + (time.perf_counter() - wait_started) * 1000.0)
            continue
        ctx.calls.append((method.upper(), path.split("?")[0], code))
        if stream:
            return code, hdrs, resp
        return code, hdrs, resp.read()
    return code, hdrs, b""


def _json(body):
    try:
        return json.loads(body or b"null")
    except ValueError:
        return None


def _text(body, n=160):
    return body[:n].decode("utf-8", "replace").replace("\n", " ")


def _no_secret(body, what):
    m = SECRET_SHAPES.search(body or b"")
    if m:
        raise Fail(f"{what}: the body carries a credential-shaped value ({m.group(0)[:12].decode(errors='replace')}…)")


def _admin_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _source_version(ctx):
    code, _, body = _http(ctx, "GET", "/", key=False, timeout=20)
    b = _json(body) if code == 200 else None
    return (b or {}).get("sourceVersion") if isinstance(b, dict) else None


# ---------------------------------------------------------------- manifest + probes

@check("meta.private_response_cache", "meta", kind="correctness", cost="light")
def private_response_cache(ctx):
    """Record build, status and cache-policy evidence without bodies or credentials. Read-only:
    no flag changes, resources or shared-cache replay. Opt in with target meta.private_response_cache
    while investigating KRTX-3971; default release runs skip this known, unremediated baseline.
    Failure is missing policy, not proof of a leak; DYNAMIC does not satisfy private, no-store."""
    if ctx.t.meta.get("private_response_cache") is not True:
        raise Skip("cache-policy evidence is opt-in: target meta.private_response_cache=true")
    version = _source_version(ctx)
    bad = []
    if isinstance(version, str) and re.fullmatch(r"git:[0-9a-f]{7,40}", version):
        ctx.metric("source_version", version)
    else:
        bad.append("GET / did not identify a git build")
    missing = 0
    for name, key, expected in (("anonymous", False, 401),
                                ("invalid", "giga-invalid-cache-key", 401),
                                ("valid", None, 200)):
        code, h, _ = _http(ctx, "GET", "/v1/me", key=key, timeout=20)
        directives = {part.strip().lower() for part in h.get("cache-control", "").split(",")}
        vary = {part.strip().lower() for part in h.get("vary", "").split(",")}
        private = "private" in directives
        no_store = "no-store" in directives
        vary_auth = "authorization" in vary
        policy_ok = private and no_store and vary_auth and "public" not in directives
        missing += int(not policy_ok)
        ctx.metric(name + "_status", code)
        ctx.metric(name + "_private", int(private))
        ctx.metric(name + "_no_store", int(no_store))
        ctx.metric(name + "_vary_authorization", int(vary_auth))
        ctx.metric(name + "_edge_dynamic", int(h.get("cf-cache-status", "").upper() == "DYNAMIC"))
        if code != expected:
            bad.append(f"{name} /v1/me -> {code}, wanted {expected}")
        if not policy_ok:
            bad.append(f"{name} /v1/me lacks private, no-store and Vary: Authorization policy")
    code, h, _ = _http(ctx, "GET", "/openapi.json", key=False, timeout=20)
    public = "public" in {part.strip().lower() for part in h.get("cache-control", "").split(",")}
    ctx.metric("public_status", code)
    ctx.metric("public_cache", int(public))
    ctx.metric("missing_cache_directives", missing)
    if code != 200 or not public:
        bad.append(f"public /openapi.json -> {code}, public cache policy present={public}")
    if bad:
        raise Fail("; ".join(bad))


@check("meta.root_manifest", "meta")
def root_manifest(ctx):
    """GET / with no key: 200 JSON manifest naming Platinum, a sourceVersion the deploy gates can
    pin ("git:<sha>"), and the documented routes (health, openapi, metrics, sandboxes), each of
    which answers as documented (public, public, admin-only, key-only). No credential in it."""
    code, h, body = _http(ctx, "GET", "/", key=False)
    b = _json(body)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET / without a key -> HTTP {code}: {_text(body)}")
    _no_secret(body, "GET /")
    if b.get("name") != "Platinum" or not b.get("version"):
        raise Fail(f"GET / manifest: name {b.get('name')!r} version {b.get('version')!r}, wanted 'Platinum' and a version")
    sv = str(b.get("sourceVersion") or "")
    ctx.metric("source_version", sv)
    # server.ts SOURCE_VERSION: PT_SOURCE_VERSION (deploy-bundle.sh stamps git:<short sha>), else the
    # checkout's git:<sha12>, else boot:<YYYY-MM-DDTHHMM> when the CP cannot tell what it runs.
    if not re.fullmatch(r"git:[0-9a-f]{7,40}|boot:\d{4}-\d{2}-\d{2}T\d{4}", sv):
        raise Fail(f"GET / sourceVersion {sv!r} is neither git:<sha> nor boot:<ts>: the deploy and host-roll gates cannot pin it")
    if sv.startswith("boot:"):
        ctx.note(f"sourceVersion {sv}: the CP could not read its git sha (PT_SOURCE_VERSION unset)")
    want = {"health": "/health", "openapi": "/openapi.json", "metrics": "/metrics", "sandboxes": "/v1/sandboxes"}
    routes = b.get("routes") or {}
    wrong = {k: routes.get(k) for k, v in want.items() if routes.get(k) != v}
    if wrong:
        raise Fail(f"GET / routes {wrong} differ from the documented {want}")
    # Each advertised route answers as its handler documents, with no key.
    expect = {"/health": (200,), "/openapi.json": (200,), "/metrics": (401,), "/v1/sandboxes": (401,)}
    bad = []
    for path, ok in expect.items():
        c, _, _ = _http(ctx, "GET", path, key=False, timeout=60)
        if c not in ok:
            bad.append(f"{path} -> {c} (wanted {ok[0]})")
    if bad:
        raise Fail("routes GET / advertises, called with no key: " + "; ".join(bad))


@check("meta.automation_policy", "meta", kind="correctness", cost="light")
def automation_policy(ctx):
    """Public guidance is discoverable without identifying a private user. Full UA observations
    are accepted without a credential and never reflected back. Database persistence is proved
    separately by the PostgreSQL integration suite, not by a 204 acknowledgement."""
    marker = f"platinum-qa/{uuid.uuid4().hex}"
    for path, expected in (("/", (200,)), ("/v1/sandboxes", (401, 403))):
        code, headers, body = _http(ctx, "GET", path, key=False,
                                   headers={"User-Agent": marker})
        if code not in expected:
            raise Fail(f"contact-free GET {path} -> {code}, wanted {expected}")
        if "/automation.md" not in headers.get("x-automation-policy", ""):
            raise Fail(f"GET {path} does not advertise the automation policy")
        if marker.encode() in body:
            raise Fail(f"GET {path} reflects the caller's raw User-Agent")
    code, headers, body = _http(ctx, "GET", "/automation.md", key=False)
    if code != 200 or headers.get("content-type", "").split(";")[0] not in (
            "text/markdown", "text/plain"):
        raise Fail(f"GET /automation.md -> {code}, not a public readable policy")
    _no_secret(body, "GET /automation.md")
    ua = f"{marker} (contact: operator@example.com; {'x' * 4096})"
    code, _, body = _http(ctx, "POST", "/telemetry/user-agent", key=False,
                          data=b"", headers={"User-Agent": ua})
    if code != 204 or body:
        raise Fail(f"raw User-Agent observation -> HTTP {code}, body bytes {len(body)}; wanted empty 204")
    ctx.metric("accepted_user_agent_bytes", len(ua.encode()))


@check("meta.admin_user_agents", "meta", kind="correctness", cost="light")
def admin_user_agents(ctx):
    """Observe two owned synthetic headers, then read their exact stored values through the
    real admin API. The email-only toggle is a text filter, never account identity discovery."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target's raw-header admin check")
    path = "/internal/admin/user-agents.json"
    code, _, _ = _http(ctx, "GET", path, key=False)
    if code not in (401, 403):
        raise Fail(f"anonymous User-Agent list -> {code}, wanted refusal")
    marker = f"AdminUserAgentGiga-{uuid.uuid4().hex}"
    ordinary = f"{marker} Browser/1.0 (opaque client)"
    contact = f"{marker} Bot/1.0 (contact: operator@example.com; {'Ab09+/=;' * 400})"
    for raw in (ordinary, contact):
        code, _, _ = _http(ctx, "POST", "/telemetry/user-agent", key=False,
                          data=b"", headers={"User-Agent": raw})
        if code != 204:
            raise Fail(f"synthetic header observation -> {code}, wanted 204")
    query = urllib.parse.urlencode({"q": marker, "limit": "100"})
    deadline = time.monotonic() + 15
    while True:
        code, _, body = _http(ctx, "GET", path + "?" + query, key=admin)
        page = _json(body)
        if code != 200 or not isinstance(page, dict) or not isinstance(page.get("rows"), list):
            raise Fail(f"admin User-Agent list -> {code}, wanted a paged JSON list")
        rows = page["rows"]
        if any(not isinstance(row, dict) for row in rows):
            raise Fail("admin User-Agent list contains a non-object row")
        if len(rows) == 2 and {row.get("rawUserAgent") for row in rows} == {ordinary, contact}:
            break
        if time.monotonic() >= deadline:
            raise Fail("admin list did not retain both complete synthetic headers")
        time.sleep(0.25)
    for row in rows:
        count = row.get("observationCount")
        if not isinstance(count, str) or not count.isdigit() or int(count) < 1:
            raise Fail("admin observation count is not a precise positive decimal string")
    code, _, body = _http(ctx, "GET", path + "?" + query + "&email=1", key=admin)
    email_page = _json(body)
    if code != 200 or not isinstance(email_page, dict):
        raise Fail(f"email-containing list -> {code}, wanted JSON")
    email_rows = email_page.get("rows")
    if (not isinstance(email_rows, list) or len(email_rows) != 1
            or not isinstance(email_rows[0], dict) or email_rows[0].get("rawUserAgent") != contact):
        raise Fail("email filter did not preserve only the complete contact-bearing header")
    code, _, body = _http(ctx, "GET", path + "?" + urllib.parse.urlencode(
        {"q": marker, "limit": "1"}), key=admin)
    one = _json(body)
    if (code != 200 or not isinstance(one, dict) or not isinstance(one.get("rows"), list)
            or len(one["rows"]) != 1 or one.get("has_more") is not True):
        raise Fail("bounded admin page did not report its remaining synthetic observation")
    ctx.metric("raw_user_agent_bytes", len(contact.encode()))
    ctx.metric("matched_header_variants", len(rows))


@check("meta.health_liveness", "meta")
def health_liveness(ctx):
    """GET /health (no key; it gates every deploy rollout): 200 {"status":"ok","ts":<now>}. A 500
    means the CP cannot SELECT from its database. The ts is fresh (the probe is memoized 500 ms,
    so it is never more than a moment old), and the answer carries no key-shaped value."""
    code, h, body = _http(ctx, "GET", "/health", key=False, timeout=30)
    b = _json(body)
    if code != 200 or not isinstance(b, dict) or b.get("status") != "ok":
        raise Fail(f"GET /health -> HTTP {code}: {_text(body, 200)} (wanted 200 status=ok: the CP cannot read its database)")
    _no_secret(body, "GET /health")
    try:
        from datetime import datetime
        ts = datetime.fromisoformat(str(b.get("ts")).replace("Z", "+00:00")).timestamp()
    except ValueError:
        raise Fail(f"GET /health ts {b.get('ts')!r} is not an ISO timestamp")
    skew = time.time() - ts
    ctx.metric("health_ts_skew_s", round(skew, 2))
    if abs(skew) > 300:
        raise Fail(f"GET /health ts is {skew:.0f}s off this client's clock: a stale or cached liveness answer")


@check("meta.health_names_build", "meta", kind="correctness", cost="light")
def health_names_build(ctx):
    """GET /health (no key) names the build the answering process runs: `version` is the same
    stamp GET / reports as sourceVersion, and `commit` is the sha inside a git:<sha> stamp (null
    for a boot:<ts> one). status, ts and the 200 the deploy gates read stay as they were. Behind a
    load balancer the two reads can land on nodes mid-roll, so a mismatch is re-read three times."""
    seen = []
    for _ in range(3):
        code, _, body = _http(ctx, "GET", "/health", key=False, timeout=30)
        b = _json(body)
        if code != 200 or not isinstance(b, dict) or b.get("status") != "ok" or not b.get("ts"):
            raise Fail(f"GET /health -> HTTP {code}: {_text(body, 200)} (wanted 200 with status=ok and ts)")
        _no_secret(body, "GET /health")
        version, commit = b.get("version"), b.get("commit")
        if not isinstance(version, str) or not version:
            raise Fail(f"GET /health names no build: version={version!r} (wanted the git:<sha> stamp GET / reports)")
        m = re.fullmatch(r"git:([0-9a-f]{7,40})(?:-dirty)?", version)
        if commit != (m.group(1) if m else None):
            raise Fail(f"GET /health commit {commit!r} does not match its version {version!r}")
        sv = _source_version(ctx)
        seen.append((version, sv))
        if version == sv:
            ctx.metric("health_version", version)
            return
        time.sleep(2)
    raise Fail(f"GET /health version and GET / sourceVersion disagree on every read: {seen}")


@check("meta.health_deep_db_writable", "meta")
def health_deep(ctx):
    """GET /health/deep (no key): 200 status=ok exactly when the DB accepts WRITES (not a standby
    in recovery, not default_transaction_read_only), else 503 status=degraded with the reason. The
    three fields agree with each other and with the status code. A 503 here FAILS the check: it is
    the 2026-07-27 shape, every heartbeat and command write 500ing while /health said ok."""
    code, _, body = _http(ctx, "GET", "/health/deep", key=False, timeout=30)
    b = _json(body)
    if not isinstance(b, dict) or code not in (200, 503):
        raise Fail(f"GET /health/deep -> HTTP {code}: {_text(body, 200)} (wanted 200 or 503 with a JSON verdict)")
    _no_secret(body, "GET /health/deep")
    db = b.get("db") if isinstance(b.get("db"), dict) else {}
    if b.get("status") == "error":
        raise Fail(f"GET /health/deep -> {code} status=error: the CP could not ask its database ({str(b.get('error'))[:160]})")
    kinds = {k: type(db.get(k)).__name__ for k in ("writable", "in_recovery", "transaction_read_only")}
    if any(v != "bool" for v in kinds.values()):
        raise Fail(f"GET /health/deep db fields are not booleans: {kinds}")
    derived = not db["in_recovery"] and not db["transaction_read_only"]
    if db["writable"] != derived:
        raise Fail(f"GET /health/deep says writable={db['writable']} but in_recovery={db['in_recovery']}, "
                   f"transaction_read_only={db['transaction_read_only']}")
    if (code == 200) != db["writable"] or (b.get("status") == "ok") != db["writable"]:
        raise Fail(f"GET /health/deep -> HTTP {code} status={b.get('status')!r} while db.writable={db['writable']}: "
                   "the code a monitor reads disagrees with the verdict")
    if not db["writable"]:
        raise Fail(f"the control plane's database refuses writes: {b.get('reason') or 'no reason given'} "
                   "(every create, stop, heartbeat and command completion fails while /health still says ok)")


@check("meta.status_page_consistent", "meta")
def status_page(ctx):
    """GET /status.json (no key): updated_at, overall and >=1 component {key, name, status, detail,
    uptime_pct, 90 days}, every status a documented level, and overall = the worst component
    (status.ts overall()). GET /status renders the same verdict as HTML: the banner for that
    level and every component by name, escaped. Neither is rate limited or keyed."""
    def feed():
        code, h, body = _http(ctx, "GET", "/status.json", key=False, timeout=60)
        b = _json(body)
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /status.json -> HTTP {code}: {_text(body, 200)} (the status feed is down: a 503 here is "
                       "the CP saying it cannot compute status)")
        return b
    s = feed()
    _no_secret(json.dumps(s).encode(), "GET /status.json")
    comps = s.get("components")
    if s.get("overall") not in LEVELS or not isinstance(comps, list) or not comps or not s.get("updated_at"):
        raise Fail(f"GET /status.json shape: overall={s.get('overall')!r}, {len(comps or [])} components, "
                   f"updated_at={s.get('updated_at')!r}")
    bad = []
    for c in comps:
        miss = [k for k in ("key", "name", "status", "detail") if not c.get(k)]
        if miss:
            bad.append(f"component {c.get('key')!r} lacks {miss}")
        if c.get("status") not in LEVELS:
            bad.append(f"component {c.get('key')!r} status {c.get('status')!r} is not a level")
        days = c.get("days")
        if not isinstance(days, list) or len(days) != 90:
            bad.append(f"component {c.get('key')!r} has {len(days) if isinstance(days, list) else days!r} days of history, wanted 90")
        elif any(d.get("status") not in LEVELS + ("no_data",) for d in days):
            bad.append(f"component {c.get('key')!r} has a day with an unknown status")
        up = c.get("uptime_pct")
        if up is not None and not (isinstance(up, (int, float)) and 0 <= up <= 100):
            bad.append(f"component {c.get('key')!r} uptime_pct {up!r} outside 0..100")
    worst = max((c.get("status") for c in comps if c.get("status") in LEVELS), key=LEVELS.index, default="operational")
    if s["overall"] != worst:
        bad.append(f"overall {s['overall']!r} but the worst component is {worst!r}")
    if bad:
        raise Fail("GET /status.json: " + "; ".join(bad[:8]))
    ctx.metric("overall", s["overall"])
    # The HTML page: each CP node caches its own payload for 15 s, so read the feed on both
    # sides of the page and accept the page agreeing with either.
    for attempt in range(2):
        code, h, html = _http(ctx, "GET", "/status", key=False, timeout=60)
        after = feed()
        if code != 200 or "text/html" not in h.get("content-type", ""):
            raise Fail(f"GET /status -> HTTP {code} {h.get('content-type')!r}: {_text(html)}")
        page = html.decode("utf-8", "replace")
        verdicts = {s["overall"], after.get("overall")}
        if any(BANNER.get(v, "\0") in page for v in verdicts):
            break
        if attempt:
            shown = next((v for k, v in BANNER.items() if v in page), None)
            raise Fail(f"GET /status shows {shown!r} while /status.json says {sorted(verdicts)}: the page and the "
                       "feed disagree about the platform's state")
        s = after
        time.sleep(16)
    esc = lambda t: str(t).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")  # noqa: E731
    missing = [c["name"] for c in comps if esc(c["name"]) not in page]
    if missing:
        raise Fail(f"GET /status does not list components {missing} that /status.json reports")


@check("meta.openapi_spec_served", "meta")
def openapi_spec(ctx):
    """GET /openapi.json (no key): 200 application/json, an OpenAPI 3.1 document with >=100
    operations, every one with a unique operationId and a response, every #/components $ref
    resolving, and the documented surface in it: /v1/sandboxes (GET+POST), /openapi.json itself
    and every route GET / advertises. /v1/contact (a website form) is documented as permanently
    out of the spec and must not appear. `giga.py coverage` and generated clients read this file."""
    code, h, body = _http(ctx, "GET", "/openapi.json", key=False, timeout=60)
    spec = _json(body)
    if code != 200 or not isinstance(spec, dict):
        raise Fail(f"GET /openapi.json -> HTTP {code} ({len(body)} bytes): {_text(body)}")
    if "application/json" not in h.get("content-type", ""):
        raise Fail(f"GET /openapi.json content-type {h.get('content-type')!r}, wanted application/json")
    ctx.metric("bytes", len(body))
    if not str(spec.get("openapi", "")).startswith("3.1") or not (spec.get("info") or {}).get("title"):
        raise Fail(f"GET /openapi.json: openapi={spec.get('openapi')!r} info.title={(spec.get('info') or {}).get('title')!r}")
    paths = spec.get("paths") or {}
    ops, ids, bad = 0, {}, []
    for p, item in paths.items():
        for m, op in (item or {}).items():
            if m not in ("get", "post", "put", "patch", "delete"):
                continue
            ops += 1
            oid = op.get("operationId")
            if not oid:
                bad.append(f"{m.upper()} {p} has no operationId")
            elif oid in ids:
                bad.append(f"operationId {oid} is used by {ids[oid]} and {m.upper()} {p}")
            else:
                ids[oid] = f"{m.upper()} {p}"
            if not op.get("responses"):
                bad.append(f"{m.upper()} {p} documents no response")
    ctx.metric("operations", ops)
    if ops < 100:
        bad.append(f"only {ops} operations")
    for p, ms in (("/v1/sandboxes", ("get", "post")), ("/openapi.json", ("get",)), ("/health", ("get",)),
                  ("/metrics", ("get",)), ("/", ("get",))):
        for m in ms:
            if m not in (paths.get(p) or {}):
                bad.append(f"{m.upper()} {p} is missing")
    leaked = [p for p in paths if p.startswith("/v1/contact")]
    if leaked:
        bad.append(f"{leaked} is in the spec (documented as permanently excluded)")
    comps = spec.get("components") or {}
    refs = set(re.findall(r'"\$ref"\s*:\s*"#/components/([^/"]+)/([^"]+)"', body.decode("utf-8", "replace")))
    dangling = sorted(f"{a}/{b}" for a, b in refs if b not in (comps.get(a) or {}))
    if dangling:
        bad.append(f"{len(dangling)} $ref(s) resolve to nothing: {dangling[:4]}")
    if bad:
        raise Fail(f"GET /openapi.json: {len(bad)} problems: " + "; ".join(bad[:8]))


# ---------------------------------------------------------------- admin-only + gated

@check("meta.metrics_admin_only", "meta")
def metrics_admin_only(ctx):
    """GET /metrics exposes per-host IPs and fleet/billing totals, so it is gated on the admin
    token on every path (Caddy :443 included): no key, a junk bearer and the org's own API key
    each get 401 with the documented one-line refusal and not one metric line. With the target's
    admin credential (meta.admin_key_file, Dev) it is 200 Prometheus text whose fleet gauges are
    consistent (hosts_healthy <= hosts_total, one aec_sandboxes series per documented state).
    The body is never printed."""
    bad = []
    for who, key in (("no key", False), ("a junk bearer", "pt_live_giga_not_a_key_" + uuid.uuid4().hex[:8]),
                     ("the org's API key", None)):
        code, h, body = _http(ctx, "GET", "/metrics", key=key, timeout=30)
        if code != 401:
            bad.append(f"{who} -> HTTP {code} (wanted 401)")
        if b"aec_" in body:
            bad.append(f"{who}: the answer carries metric series ({body.count(b'aec_')} 'aec_' tokens)")
        elif code == 401 and METRICS_REFUSAL not in body.decode("utf-8", "replace"):
            bad.append(f"{who}: 401 without the documented refusal: {_text(body, 80)!r}")
    if bad:
        raise Fail("GET /metrics is not admin-only: " + "; ".join(bad))
    admin = _admin_key(ctx)
    if not admin:
        ctx.note("no meta.admin_key_file: the refusals were checked, the admin read was not")
        return
    code, h, body = _http(ctx, "GET", "/metrics", key=admin, timeout=60)
    if code != 200:
        raise Fail(f"GET /metrics with the admin credential -> HTTP {code} ({len(body)} bytes): an operator's scraper gets nothing")
    if not h.get("content-type", "").startswith("text/plain"):
        raise Fail(f"GET /metrics content-type {h.get('content-type')!r}, wanted text/plain (Prometheus exposition)")
    text = body.decode("utf-8", "replace")
    series = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        m = re.fullmatch(r"([a-zA-Z_:][a-zA-Z0-9_:]*(?:\{[^}]*\})?)\s+(-?[0-9.eE+-]+|NaN|[+-]Inf)", line.strip())
        if not m:
            raise Fail(f"GET /metrics line {len(series) + 1} is not Prometheus exposition: {line[:40]!r}…")
        series[m.group(1)] = float(m.group(2))
    ctx.metric("series", len(series))
    probs = []
    for name in ("aec_hosts_total", "aec_hosts_healthy"):
        if name not in series:
            probs.append(f"{name} missing")
    states = {s for s in series if s.startswith("aec_sandboxes{")}
    want = {f'aec_sandboxes{{state="{s}"}}' for s in ("running", "stopped", "archived", "failed-start")}
    if not want <= states:
        probs.append(f"aec_sandboxes lacks {sorted(want - states)}")
    if "# TYPE aec_sandboxes gauge" not in text:
        probs.append("no '# TYPE aec_sandboxes gauge'")
    if not probs and series["aec_hosts_healthy"] > series["aec_hosts_total"]:
        probs.append(f"aec_hosts_healthy {series['aec_hosts_healthy']:.0f} > aec_hosts_total {series['aec_hosts_total']:.0f}")
    if probs:
        raise Fail("GET /metrics (admin): " + "; ".join(probs))


@check("meta.db_egress_counters", "meta")
def db_egress_counters(ctx):
    """The control plane counts the bytes every database statement returns (the provider bills
    them as egress) and /metrics carries the totals: platinum_cp_db_egress_bytes_total and
    platinum_cp_db_egress_statements_total for the request pool, the rolling rate (-1 until one
    budget span has closed) and the budget it is held to (app_config limits.db_egress_budget_mbps).
    After a few API reads the request pool has answered statements, and every answered statement
    returned at least its 6-byte ReadyForQuery, so bytes >= 6 x statements on every pool."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs meta.admin_key_file (/metrics is admin-only)")
    for _ in range(3):
        code, _h, body = _http(ctx, "GET", "/v1/sandboxes?limit=1", timeout=30)
        if code != 200:
            raise Fail(f"GET /v1/sandboxes?limit=1 -> HTTP {code}: {_text(body, 80)!r}")
    code, _h, body = _http(ctx, "GET", "/metrics", key=admin, timeout=60)
    if code != 200:
        raise Fail(f"GET /metrics with the admin credential -> HTTP {code}")
    text = body.decode("utf-8", "replace")
    by = {}
    for name, pool, v in re.findall(r'^(platinum_cp_db_egress_(?:bytes|statements)_total)\{pool="([^"]+)"\} (\d+)$', text, re.M):
        by.setdefault(pool, {})[name.split("_")[-2]] = int(v)
    req = by.get("req") or {}
    if not req.get("statements") or not req.get("bytes"):
        raise Fail(f"no request-pool egress counters after three API reads: {by or 'no platinum_cp_db_egress_* series'}")
    ctx.metric("req_egress_bytes", req["bytes"])
    ctx.metric("req_egress_statements", req["statements"])
    bad = [f"{p}: {c.get('bytes', 0)} bytes < 6 x {c.get('statements', 0)} statements"
           for p, c in by.items() if c.get("bytes", 0) < 6 * c.get("statements", 0)]
    rate = re.search(r"^platinum_cp_db_egress_rate_bytes_per_second (-?\d+)$", text, re.M)
    budget = re.search(r"^platinum_cp_db_egress_budget_bytes_per_second (\d+)$", text, re.M)
    if not rate or int(rate.group(1)) < -1:
        bad.append(f"rate gauge missing or below -1: {rate.group(0) if rate else None}")
    if not budget:
        bad.append("budget gauge missing")
    if bad:
        raise Fail("db egress counters: " + "; ".join(bad))


@check("meta.install_bundle_gated", "meta")
def install_bundle_gated(ctx):
    """GET /install/source.tar.gz hands a new host what it needs to join the fleet, so it is gated
    on a live host bootstrap token (hostBootstrapAuth.ts): no credential, the org's API key, a junk
    htok_ token in the header and one in ?token= each get 403 with the one documented message
    (it never says WHICH guess was close) and not one byte of gzip. Side-effect free: a pure read."""
    bad = []
    junk = "htok_" + uuid.uuid4().hex[:26].upper()
    for who, key, q in (("no credential", False, ""), ("the org's API key", None, ""),
                        ("a junk htok_ bearer", junk, ""), ("a junk ?token=", False, "?token=" + junk),
                        ("a malformed bearer", "htok_" + "x" * 300, "")):
        code, h, body = _http(ctx, "GET", "/install/source.tar.gz" + q, key=key, timeout=60)
        if body[:2] == b"\x1f\x8b" or "gzip" in h.get("content-type", ""):
            bad.append(f"{who} -> HTTP {code} with a gzip body ({len(body)} bytes): the host bundle is downloadable without a token")
        elif code != 403:
            bad.append(f"{who} -> HTTP {code} (wanted 403): {_text(body, 80)!r}")
        elif _text(body).strip() != BOOTSTRAP_DENIED:
            bad.append(f"{who}: 403 says {_text(body, 80)!r}, wanted the single documented denial")
    if bad:
        raise Fail("GET /install/source.tar.gz: " + "; ".join(bad))


@check("meta.install_script_edge_port", "meta", kind="correctness", cost="light")
def install_script_edge_port(ctx):
    """The served /install.sh (minted token, admin, Dev; 60 s, deleted afterwards) configures the
    host's edge proxy on ONE port: the EDGE_PORT it writes into edge-proxy.env is the port its
    start gate waits for with ss and the port its loopback probe dials, and setup-vsock-rpc.sh is
    told PT_EDGE_PORT only when that port is not 80. A control plane on the default port serves
    exactly the :80 script the fleet always ran; one on PT_EDGE_PORT (a host beside the Compose
    control plane, whose Caddy holds :80) gets that port everywhere and its firewall."""
    mutating(ctx)
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs meta.admin_key_file (an operator mints host bootstrap tokens)")
    code, _, body = _http(ctx, "POST", "/v1/admin/hosts/bootstrap-tokens", key=admin, timeout=30,
                          data=json.dumps({"label": f"giga-tmp-edge-port-{ctx.run_id}", "ttl_seconds": 60}).encode(),
                          headers={"Content-Type": "application/json"})
    minted = _json(body) if code == 201 else None
    if not isinstance(minted, dict) or not minted.get("id") or not str(minted.get("token_returned_once", "")).startswith("htok_"):
        raise Fail(f"mint a host bootstrap token (admin) -> HTTP {code}: no id/token in the answer")
    try:
        code, _, body = _http(ctx, "GET", "/install.sh", key=minted["token_returned_once"], timeout=60)
        if code != 200:
            raise Fail(f"/install.sh with a live token -> HTTP {code}")
        script = body.decode("utf-8", "replace")
        if "edge-proxy.env" not in script:
            raise Skip("this control plane ships no edge proxy in /install.sh (EDGE_HMAC_SECRET or the database URL unset)")
        written = re.findall(r"^EDGE_PORT=(\d+)$", script, re.M)
        gated = set(re.findall(r"ss -ltn \| grep -qE ':(\d+)\[\[:space:\]\]'", script))
        probed = re.findall(r"--connect-timeout 2 http://127\.0\.0\.1(?::(\d+))?/", script)
        vsock = re.findall(r" PT_EDGE_PORT='(\d+)' ", script)
        if len(written) != 1:
            raise Fail(f"/install.sh writes EDGE_PORT {len(written)} times, wanted once")
        port = written[0]
        ctx.metric("edge_port", int(port))
        if gated != {port}:
            raise Fail(f"/install.sh writes EDGE_PORT={port} but its start gate waits for {sorted(gated)}: "
                       "a host whose edge listens elsewhere would fail the install, or pass it with a dead edge")
        if [p or "80" for p in probed] != [port]:
            raise Fail(f"/install.sh probes the edge on {[p or '80' for p in probed]}, wanted [{port}]")
        if "bash infra/scripts/setup-vsock-rpc.sh" in script and vsock != ([] if port == "80" else [port]):
            raise Fail(f"setup-vsock-rpc.sh is told PT_EDGE_PORT {vsock} for edge port {port}: "
                       + ("the fleet's :80 script changed" if port == "80" else "the edge port is left unfirewalled"))
    finally:
        _http(ctx, "DELETE", f"/v1/admin/hosts/bootstrap-tokens/{minted['id']}", key=admin, timeout=30)


@check("meta.install_bundle_with_bootstrap_token", "meta")
def install_bundle_with_token(ctx):
    """With a host bootstrap token an operator minted (admin, Dev; 180 s, deleted afterwards): a
    request pinned to a version the CP is not serving gets 409 naming the served version in
    X-Platinum-Version; pinned to the served version it gets 200 application/gzip whose bytes are
    gzip (1f 8b), match Content-Length, are a plausible size (1 MiB..2 GiB) and unpack to a tar
    with bin/host-agent, bin/invm-agent and a VERSION equal to GET /'s sourceVersion. Reading the
    bundle must NOT consume the token (only host registration does). Nothing is written to disk."""
    mutating(ctx)
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs meta.admin_key_file (an operator mints host bootstrap tokens)")
    code, _, body = _http(ctx, "POST", "/v1/admin/hosts/bootstrap-tokens", key=admin, timeout=30,
                          data=json.dumps({"label": f"giga-tmp-install-{ctx.run_id}", "ttl_seconds": 180}).encode(),
                          headers={"Content-Type": "application/json"})
    minted = _json(body) if code == 201 else None
    if not isinstance(minted, dict) or not minted.get("id") or not str(minted.get("token_returned_once", "")).startswith("htok_"):
        raise Fail(f"mint a host bootstrap token (admin) -> HTTP {code}: no id/token in the answer")
    tid, tok = minted["id"], minted["token_returned_once"]
    try:
        served = _source_version(ctx)
        if not served:
            raise Fail("GET / names no sourceVersion to pin the bundle to")
        code, h, body = _http(ctx, "GET", "/install/source.tar.gz", key=tok, timeout=60,
                              headers={"X-Platinum-Expected-Version": "git:000000000000"})
        if code != 409 or body[:2] == b"\x1f\x8b":
            raise Fail(f"a bundle request pinned to a version the CP does not serve -> HTTP {code} ({len(body)} bytes), "
                       "wanted 409: a host would install a bundle from a different release than it asked for")
        if not str(h.get("x-platinum-version", "")).startswith(("git:", "boot:")):
            raise Fail(f"409 version mismatch without X-Platinum-Version (got {h.get('x-platinum-version')!r}): "
                       "the installer cannot say what the CP serves")
        for attempt in range(3):   # a blue-green swap can put the next request on the other release
            code, h, resp = _http(ctx, "GET", "/install/source.tar.gz", key=tok, timeout=300, stream=True,
                                  headers={"X-Platinum-Expected-Version": served})
            if code != 409:
                break
            served = h.get("x-platinum-version") or served
            resp.read()
            ctx.note(f"bundle 409 on attempt {attempt + 1}: the CP serves {served}; re-pinned")
        if code != 200:
            body = resp.read() if hasattr(resp, "read") else resp
            raise Fail(f"bundle with a live token pinned to {served} -> HTTP {code}: {_text(body)} (a new host cannot install)")
        if "gzip" not in h.get("content-type", "") or h.get("x-platinum-version") != served:
            resp.read()
            raise Fail(f"bundle answer content-type {h.get('content-type')!r}, X-Platinum-Version "
                       f"{h.get('x-platinum-version')!r} (wanted application/gzip and {served})")
        stats, names, version = _read_bundle(resp)
        ctx.metric("bundle_bytes", stats["n"])
        ctx.time("bundle_download", stats["ms"])
        clen = int(h.get("content-length") or -1)
        probs = []
        if stats["head"] != b"\x1f\x8b":
            probs.append(f"first bytes {stats['head']!r} are not gzip magic")
        if clen >= 0 and clen != stats["n"]:
            probs.append(f"Content-Length {clen} but {stats['n']} bytes arrived (a truncated bundle)")
        if not (1 << 20) <= stats["n"] <= (2 << 30):
            probs.append(f"{stats['n']} bytes is not a plausible host bundle (1 MiB..2 GiB)")
        if stats.get("error"):
            probs.append(f"does not unpack: {stats['error']}")
        for need in ("bin/host-agent", "bin/invm-agent"):
            if need not in names:
                probs.append(f"no {need} in the tar")
        if version != served:
            probs.append(f"./VERSION reads {version!r}, the CP serves {served}")
        if probs:
            raise Fail("the host install bundle: " + "; ".join(probs))
        ctx.metric("bundle_members", len(names))
        code, _, body = _http(ctx, "GET", "/v1/admin/hosts/bootstrap-tokens", key=admin, timeout=30)
        row = next((r for r in (_json(body) or []) if isinstance(r, dict) and r.get("id") == tid), None)
        if row is None:
            ctx.note(f"token {tid} not in the admin list (HTTP {code}); its consumption was not checked")
        elif row.get("usedAt"):
            raise Fail("downloading the bundle consumed the bootstrap token (usedAt set): the installer's next "
                       "request, host registration, would be refused")
    finally:
        _http(ctx, "DELETE", f"/v1/admin/hosts/bootstrap-tokens/{tid}", key=admin, timeout=30)


def _read_bundle(resp):
    """Stream the bundle through gzip+tar without touching disk: (stats, member names, VERSION)."""
    class Counting(io.RawIOBase):
        def __init__(self, r):
            self.r, self.n, self.head = r, 0, b""

        def readable(self):
            return True

        def readinto(self, b):
            chunk = self.r.read(len(b))
            if not self.head:
                self.head = chunk[:2]
            self.n += len(chunk)
            b[:len(chunk)] = chunk
            return len(chunk)
    t0 = time.perf_counter()
    src = Counting(resp)
    names, version, err = set(), None, None
    try:
        with tarfile.open(fileobj=io.BufferedReader(src, 1 << 20), mode="r|gz") as tf:
            for m in tf:
                name = m.name[2:] if m.name.startswith("./") else m.name
                names.add(name)
                if name == "VERSION" and m.isfile() and m.size < 4096:   # "<sourceVersion>\n<built at>\n"
                    version = (tf.extractfile(m).read().decode("utf-8", "replace").splitlines() or [""])[0].strip()
    except (tarfile.TarError, OSError, EOFError) as e:
        err = f"{type(e).__name__}: {str(e)[:120]}"
    while resp.read(1 << 20):   # the gzip trailer and tar padding count toward Content-Length
        pass
    resp.close()
    stats = {"n": src.n, "head": src.head, "ms": (time.perf_counter() - t0) * 1000.0}
    if err:
        stats["error"] = err
    return stats, names, version


# infra/compose/install.sh: what the one-command control-plane installer reads from the API.
INSTALL_CMD = re.compile(r"^curl -fsSL -H 'Authorization: Bearer (htok_[A-Za-z0-9]+)' (\S+)/install\.sh "
                         r"\| sudo bash -s -- (htok_[A-Za-z0-9]+) (\S+) (\S+) (\S+)$")


@check("meta.compose_installer_contract", "meta", kind="correctness", cost="light")
def compose_installer_contract(ctx):
    """The answers infra/compose/install.sh acts on, from the live API: a kept API key is kept
    only while GET /v1/sandboxes?limit=1 answers it 200, and a junk key gets 401 there (else the
    installer keeps a dead key or mints a new one on every run); a sign-in carrying the API's own
    origin, as the installer sends it, is judged on the password (401), never refused for its
    origin; and the host command it prints is the bootstrap-tokens mint's install_command for
    the region it names, with expires_at (Dev; the token lives 60 s and is deleted)."""
    code, _, _ = _http(ctx, "GET", "/v1/sandboxes?limit=1")
    if code != 200:
        raise Fail(f"GET /v1/sandboxes?limit=1 with a working key -> HTTP {code}, wanted 200")
    code, _, _ = _http(ctx, "GET", "/v1/sandboxes?limit=1", key="pt_live_" + uuid.uuid4().hex[:8] + "_" + uuid.uuid4().hex)
    if code != 401:
        raise Fail(f"GET /v1/sandboxes?limit=1 with a junk key -> HTTP {code}, wanted 401")
    origin = ctx.t.api.rstrip("/")
    code, _, body = _http(ctx, "POST", "/api/auth/sign-in/email", key=False, timeout=30,
                          data=json.dumps({"email": f"giga-install-{uuid.uuid4().hex[:12]}@example.com",
                                           "password": uuid.uuid4().hex}).encode(),
                          headers={"Content-Type": "application/json", "Origin": origin})
    if code != 401:
        raise Fail(f"sign-in with a wrong password and Origin {origin} -> HTTP {code} ({_text(body, 120)!r}), wanted 401")
    _no_secret(body, "a refused sign-in")
    mutating(ctx)
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs meta.admin_key_file (the installer mints the host command with ADMIN_TOKEN)")
    code, _, body = _http(ctx, "POST", "/v1/admin/hosts/bootstrap-tokens", key=admin, timeout=30,
                          data=json.dumps({"label": f"giga-tmp-compose-install-{ctx.run_id}", "region": "eu-west",
                                           "ttl_seconds": 60}).encode(),
                          headers={"Content-Type": "application/json"})
    minted = _json(body) if code == 201 else None
    if not isinstance(minted, dict) or not minted.get("id"):
        raise Fail(f"mint a host bootstrap token with a region -> HTTP {code}, wanted 201 with an id")
    try:
        m = INSTALL_CMD.match(str(minted.get("install_command") or ""))
        if not m:
            raise Fail("install_command is not `curl … /install.sh | sudo bash -s -- <token> <api> <region> <zone>`")
        tok_h, api_h, tok_a, api_a, region, zone = m.groups()
        if not (tok_h == tok_a == minted.get("token_returned_once")) or api_h != api_a:
            raise Fail("install_command names two different tokens or API URLs, or not the minted token")
        if (region, zone) != ("eu-west", "eu-west"):
            raise Fail(f"install_command joins region {region!r} zone {zone!r}, wanted the requested eu-west eu-west")
        try:
            exp = time.mktime(time.strptime(str(minted.get("expires_at", ""))[:19], "%Y-%m-%dT%H:%M:%S"))
        except ValueError:
            raise Fail(f"expires_at {minted.get('expires_at')!r} is not an ISO timestamp")
        if exp <= time.mktime(time.gmtime()) - 5:
            raise Fail(f"expires_at {minted.get('expires_at')} is already past")
    finally:
        _http(ctx, "DELETE", f"/v1/admin/hosts/bootstrap-tokens/{minted['id']}", key=admin, timeout=30)


# ---------------------------------------------------------------- OAuth screens

def _form(fields):
    return urllib.parse.urlencode(fields).encode(), {"Content-Type": "application/x-www-form-urlencoded",
                                                     "Accept": "text/html"}


def _no_session_granted(h, body, what):
    """Neither a session cookie, nor a redirect carrying an authorization code, nor a token."""
    cookie = h.get("set-cookie", "")
    if re.search(r"(session_token|better-auth\.session)[^=]*=[^;]{8,}", cookie):
        raise Fail(f"{what}: the answer sets a session cookie for a caller who never signed in")
    loc = h.get("location", "")
    if re.search(r"[?&](code|access_token)=", loc):
        raise Fail(f"{what}: the answer redirects with an authorization code/token ({loc.split('?')[0]}?…)")
    _no_secret(body, what)


@check("oauth.pages_without_session", "oauth")
def oauth_pages(ctx):
    """The OAuth login and consent screens, opened with no session (a pure read): without the
    signed oauth_query (no sig) each answers 400 HTML "Invalid or expired authorization
    request."; the login screen with a sig renders its form (200, Cache-Control no-store, posting
    back to /oauth/login); the consent screen for a client it cannot show answers 401 "Sign in
    again". A client_id carrying markup is escaped wherever the page repeats it. Never a 5xx,
    a session, a code or a token."""
    bad = []
    for path in ("/oauth/login", "/oauth/consent", "/oauth/consent?client_id=giga"):
        code, h, body = _http(ctx, "GET", path, key=False, headers={"Accept": "text/html"})
        _no_session_granted(h, body, f"GET {path}")
        if code != 400 or OAUTH_INVALID not in body.decode("utf-8", "replace"):
            bad.append(f"GET {path} (no signed request) -> HTTP {code}: {_text(body, 80)!r} (wanted 400 '{OAUTH_INVALID}')")
    q = urllib.parse.urlencode({"client_id": "giga", "scope": "sandboxes:read", "sig": "giga-forged-" + uuid.uuid4().hex[:8]})
    code, h, body = _http(ctx, "GET", f"/oauth/login?{q}", key=False, headers={"Accept": "text/html"})
    page = body.decode("utf-8", "replace")
    _no_session_granted(h, body, "GET /oauth/login?sig=…")
    if code != 200 or 'action="/oauth/login"' not in page or 'name="oauth_query"' not in page:
        bad.append(f"GET /oauth/login with a sig -> HTTP {code}: no login form posting to /oauth/login")
    elif "no-store" not in h.get("cache-control", ""):
        bad.append(f"GET /oauth/login: Cache-Control {h.get('cache-control')!r}, wanted no-store (a shared cache would replay the form)")
    mark = "giga" + uuid.uuid4().hex[:6]
    xss = f'<script>{mark}</script>"'
    q = urllib.parse.urlencode({"client_id": xss, "scope": "sandboxes:read", "sig": "giga-forged"})
    code, h, body = _http(ctx, "GET", f"/oauth/consent?{q}", key=False, headers={"Accept": "text/html"})
    page = body.decode("utf-8", "replace")
    _no_session_granted(h, body, "GET /oauth/consent?client_id=…&sig=…")
    if code >= 500 or code == 0:
        bad.append(f"GET /oauth/consent for an unknown client -> HTTP {code} (a server error)")
    elif code != 401 or "Sign in again" not in page:
        bad.append(f"GET /oauth/consent for an unknown client, no session -> HTTP {code}: {_text(body, 80)!r} "
                   "(wanted 401 'Sign in again to review this authorization request.')")
    if f"<script>{mark}" in page:
        bad.append("GET /oauth/consent reflects client_id unescaped: a crafted authorize link runs script on the API origin")
    if bad:
        raise Fail("; ".join(bad))


@check("oauth.posts_without_session_refused", "oauth")
def oauth_posts(ctx):
    """POSTing the OAuth forms with no session. Login: without a signed oauth_query -> 400 HTML;
    with a forged one and a password for an account that does not exist -> 4xx with the login
    page's "Email or password is incorrect.". Consent: without oauth_query -> 400 JSON
    {code: bad_request}; with a forged one -> 4xx. Never a 5xx, a session cookie, a redirect
    carrying a code, or a token. Skips on prod (a sign-in attempt is not a read)."""
    mutating(ctx)
    bad = []
    data, hdr = _form({"email": "giga@example.invalid", "password": "x"})
    code, h, body = _http(ctx, "POST", "/oauth/login", key=False, data=data, headers=hdr)
    _no_session_granted(h, body, "POST /oauth/login (no oauth_query)")
    if code != 400 or OAUTH_INVALID not in body.decode("utf-8", "replace"):
        bad.append(f"POST /oauth/login without oauth_query -> HTTP {code}: {_text(body, 80)!r} (wanted 400)")
    forged = urllib.parse.urlencode({"client_id": "giga", "scope": "sandboxes:read", "sig": "giga-forged-" + uuid.uuid4().hex[:8]})
    data, hdr = _form({"email": f"giga-nobody-{uuid.uuid4().hex[:10]}@example.invalid",
                       "password": "giga-" + uuid.uuid4().hex, "oauth_query": forged})
    code, h, body = _http(ctx, "POST", "/oauth/login", key=False, data=data, headers=hdr)
    _no_session_granted(h, body, "POST /oauth/login (wrong password)")
    if code >= 500 or code == 0:
        bad.append(f"POST /oauth/login with a wrong password -> HTTP {code} (a server error, wanted 4xx)")
    elif not 400 <= code < 500:
        bad.append(f"POST /oauth/login with a wrong password -> HTTP {code} (wanted a 4xx refusal)")
    elif "Email or password is incorrect." not in body.decode("utf-8", "replace"):
        bad.append(f"POST /oauth/login with a wrong password -> {code} without the login page's error: {_text(body, 80)!r}")
    ctx.metric("login_wrong_password_code", code)
    data, hdr = _form({"accept": "true"})
    code, h, body = _http(ctx, "POST", "/oauth/consent", key=False, data=data, headers=hdr)
    b = _json(body)
    _no_session_granted(h, body, "POST /oauth/consent (no oauth_query)")
    if code != 400 or not isinstance(b, dict) or b.get("code") != "bad_request":
        bad.append(f"POST /oauth/consent without oauth_query -> HTTP {code}: {_text(body, 80)!r} (wanted 400 code=bad_request)")
    data, hdr = _form({"accept": "true", "oauth_query": forged})
    code, h, body = _http(ctx, "POST", "/oauth/consent", key=False, data=data, headers=hdr)
    _no_session_granted(h, body, "POST /oauth/consent (forged request, no session)")
    if code >= 500 or code == 0 or not 400 <= code < 500:
        bad.append(f"POST /oauth/consent with a forged request and no session -> HTTP {code}: {_text(body, 80)!r} (wanted 4xx)")
    ctx.metric("consent_forged_code", code)
    if bad:
        raise Fail("; ".join(bad))


@check("meta.reliability_metrics", "meta", kind="correctness", cost="light")
def reliability_metrics(ctx):
    """Fixed-class CP diagnostics are admin-only and off by default. Never print the
    scrape: other sections contain fleet identities. Enablement is an operator action,
    not a test side effect. meta.reliability_metrics_enabled states the expected switch."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("reliability metrics needs the target's existing admin_key_file; no credential widening")
    for key in (False, "giga-invalid-reliability-key"):
        code, _, body = _http(ctx, "GET", "/metrics", key=key)
        if code != 401 or b"platinum_request_db_" in body:
            raise Fail("reliability metrics escaped the existing admin boundary")
    # Exercise a read-only real request; no customers or resource bodies recorded.
    code, _, _ = _http(ctx, "GET", "/v1/sandboxes?limit=1", key=admin)
    if code != 200:
        raise Fail(f"synthetic read returned {code}")
    code, _, body = _http(ctx, "GET", "/metrics", key=admin)
    if code != 200:
        raise Fail(f"admin scrape returned {code}")
    text = body.decode()
    expected = 1 if ctx.t.meta.get("reliability_metrics_enabled") is True else 0
    if f"platinum_reliability_metrics_enabled {expected}\n" not in text:
        raise Fail("reliability switch does not match the target's explicit expectation")
    if "platinum_request_db_server_execution_available 0\n" not in text:
        raise Fail("client timing must not claim pure server SQL execution")
    rows = [line for line in text.splitlines() if line.startswith("platinum_request_db_phase_seconds_count")]
    if expected:
        if not rows or not any('phase="driver_wait"' in r for r in rows) or not any('phase="assigned_round_trip"' in r for r in rows):
            raise Fail("enabled request did not produce both measured phases")
        pattern = r'platinum_request_db_phase_seconds_count\{pool="(request|overflow)",phase="(driver_wait|assigned_round_trip)",outcome="(ok|error)"\} [0-9.eE+\-]+'
        if any(not re.fullmatch(pattern, r) for r in rows):
            raise Fail("request DB diagnostic labels are not fixed classes")
    elif rows:
        raise Fail("disabled diagnostics exposed retained observations")
    ctx.metric("enabled", expected)
    ctx.metric("phase_series", len(rows))



@check("meta.reliability_operation_stages", "meta", kind="correctness", cost="light")
def reliability_operation_stages(ctx):
    """No resource mutation: a fresh nonexistent synthetic sandbox must refuse expose.
    Enabled operator-only diagnostics show actual API/DB work, never invented queues.
    Opt-in because it sends a POST, even though its resource cannot exist."""
    if ctx.t.meta.get("reliability_metrics_enabled") is not True:
        raise Skip("operation diagnostics requires explicit enabled synthetic target")
    mutating(ctx)
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("existing admin_key_file required; no credential widening")
    def counts(text):
        values = {}
        for line in text.splitlines():
            if line.startswith("platinum_operation_stage_seconds_count{"):
                name, value = line.rsplit(" ", 1)
                values[name] = float(value)
        return values
    before_code, _, before_body = _http(ctx, "GET", "/metrics", key=admin)
    if before_code != 200:
        raise Fail(f"operator baseline scrape returned {before_code}")
    before = counts(before_body.decode())
    name = "sbx_" + uuid.uuid4().hex[:26].upper()
    code, _, _ = _http(ctx, "POST", f"/v1/sandboxes/{name}/expose", key=admin,
                       data=b'{"port":8080,"public":false}', headers={"Content-Type": "application/json"})
    if code != 404:
        raise Fail(f"nonexistent synthetic expose returned {code}, expected 404")
    code, _, body = _http(ctx, "GET", "/metrics", key=admin)
    if code != 200:
        raise Fail(f"operator scrape returned {code}")
    text = body.decode()
    rows = [r for r in text.splitlines() if r.startswith("platinum_operation_stage_seconds_count{")]
    needed = ('operation="expose",stage="api_total",outcome="error"',
              'operation="expose",stage="db_driver_wait",outcome="ok"',
              'operation="expose",stage="db_assigned_round_trip",outcome="ok"')
    after = counts(text)
    if any(not any(n in key and after[key] > before.get(key, 0) for key in after) for n in needed):
        raise Fail("synthetic request did not increase actual API and DB phase counts")
    if 'platinum_operation_stage_available{operation="expose",stage="api_queue"} 0' not in text:
        raise Fail("API pre-dispatch queue must be explicitly unavailable")
    pattern = r'platinum_operation_stage_seconds_count\{operation="(expose|volume_attach)",stage="(api_total|db_driver_wait|db_assigned_round_trip|storage_gateway_round_trip|host_command_wait)",outcome="(ok|error|deadline)"\} [0-9.eE+\-]+'
    if any(not re.fullmatch(pattern, r) for r in rows):
        raise Fail("stage labels are not fixed classes")
    ctx.metric("operation_series", len(rows))
