"""OIDC login from CI (/v1/auth/oidc, apps/api/src/oidc): an owner or admin manages trusts, and the
public exchange refuses a token no trust admits before it fetches anything of its issuer.

A full exchange needs an https issuer whose JWKS the control plane can fetch, which no target here
has; oidc.int.test.ts signs tokens with a test issuer for that path. This check drives what a live
API must answer without one: the trust lifecycle, the tenant-pin rule on a shared issuer, and the
exchange's refusals."""
from __future__ import annotations

import base64
import json
import time
import uuid

from checks_deep_account import Undo, call, expect, mutating, refusal, show
from core import Fail, check

GITHUB_ISSUER = "https://token.actions.githubusercontent.com"


def _b64(obj):
    return base64.urlsafe_b64encode(json.dumps(obj, separators=(",", ":")).encode()).rstrip(b"=").decode()


def _token(alg, iss, aud, sub):
    """An unsigned JWT: the exchange must refuse it before any signature check matters."""
    now = int(time.time())
    return ".".join((_b64({"alg": alg, "typ": "JWT", "kid": "giga"}),
                     _b64({"iss": iss, "aud": aud, "sub": sub, "iat": now, "exp": now + 300}), "AAAA"))


@check("auth.oidc_trust_lifecycle", "auth", kind="correctness", cost="light", needs=("user_token",))
def oidc_trust_lifecycle(ctx):
    """POST /v1/auth/oidc/trusts makes a trust (201, oidct_ id, the run key as created_by, scopes and TTL
    as sent), GET lists it and reads it back, a GitHub trust that does not pin a tenant is refused
    (400 bad_trust) and stores nothing, the public exchange refuses an alg none token (400 unsupported_alg)
    and a token of an issuer no org trusts (401 untrusted_issuer), and DELETE answers 200 keys_revoked 0,
    after which the trust reads 404 and a second delete 404s."""
    mutating(ctx)
    tag = uuid.uuid4().hex[:12]
    issuer = f"https://giga-oidc-{tag}.example.com"
    body = {"name": f"giga-oidc-{ctx.run_id}"[:120], "issuer": issuer, "audience": f"giga-{tag}",
            "subject_pattern": f"repo:giga-{tag}/*", "scopes": ["sandboxes:read"], "ttl_seconds": 600}
    with Undo(ctx) as undo:
        code, t, ms = call(ctx, "POST", "/v1/auth/oidc/trusts", body)
        expect(code, t, 201, "POST /v1/auth/oidc/trusts")
        ctx.time("oidc_trust_create", ms)
        tid = (t or {}).get("id")
        if not isinstance(tid, str) or not tid.startswith("oidct_"):
            raise Fail(f"trust id {tid!r}, wanted oidct_…: {show(t)}")
        undo.add(f"delete trust {tid}", lambda: call(ctx, "DELETE", f"/v1/auth/oidc/trusts/{tid}", record=False))
        if t.get("issuer") != issuer or t.get("scopes") != ["sandboxes:read"] or t.get("ttl_seconds") != 600:
            raise Fail(f"trust as created does not carry what was sent: {show(t)}")
        if not str(t.get("created_by") or "").startswith("key_"):
            raise Fail(f"a trust made with an API key records created_by {t.get('created_by')!r}, wanted that key's key_ id")

        code, lst, _ = call(ctx, "GET", "/v1/auth/oidc/trusts")
        expect(code, lst, 200, "GET /v1/auth/oidc/trusts")
        if not any(r.get("id") == tid for r in (lst or {}).get("trusts", [])):
            raise Fail(f"{tid} is not in GET /v1/auth/oidc/trusts")
        code, one, _ = call(ctx, "GET", f"/v1/auth/oidc/trusts/{tid}")
        expect(code, one, 200, f"GET /v1/auth/oidc/trusts/{tid}")
        if one.get("subject_pattern") != body["subject_pattern"]:
            raise Fail(f"read-back subject_pattern {one.get('subject_pattern')!r}, wanted {body['subject_pattern']!r}")

        unpinned = {**body, "issuer": GITHUB_ISSUER, "subject_pattern": "repo:*"}
        code, b, _ = call(ctx, "POST", "/v1/auth/oidc/trusts", unpinned)
        if code == 201 and isinstance(b, dict) and b.get("id"):
            bad = b["id"]
            undo.add(f"delete trust {bad}", lambda: call(ctx, "DELETE", f"/v1/auth/oidc/trusts/{bad}", record=False))
        refusal(code, b, 400, "a GitHub trust with no tenant pin", "bad_trust")

        code, b, _ = call(ctx, "POST", "/v1/auth/oidc/exchange", {"token": _token("none", issuer, body["audience"], f"repo:giga-{tag}/x")}, key=False)
        refusal(code, b, 400, "exchange of an alg none token", "unsupported_alg")
        stranger = f"https://giga-oidc-untrusted-{tag}.example.com"
        code, b, ms = call(ctx, "POST", "/v1/auth/oidc/exchange", {"token": _token("RS256", stranger, "giga", "repo:giga/x")}, key=False)
        refusal(code, b, 401, "exchange of a token whose issuer no org trusts", "untrusted_issuer")
        ctx.time("oidc_exchange_refused", ms)

        code, d, ms = call(ctx, "DELETE", f"/v1/auth/oidc/trusts/{tid}")
        expect(code, d, 200, f"DELETE /v1/auth/oidc/trusts/{tid}")
        ctx.time("oidc_trust_delete", ms)
        if d.get("keys_revoked") != 0:
            raise Fail(f"deleting a trust that minted nothing revoked {d.get('keys_revoked')!r} keys, wanted 0")
        code, b, _ = call(ctx, "GET", f"/v1/auth/oidc/trusts/{tid}")
        refusal(code, b, 404, "GET of a deleted trust", "not_found")
        code, b, _ = call(ctx, "DELETE", f"/v1/auth/oidc/trusts/{tid}")
        refusal(code, b, 404, "a second DELETE of the trust", "not_found")
