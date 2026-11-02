"""Isolation and auth: no key, a bad key, internal routes, and another org's sandbox
are all refused (verify/e2e-deep.sh A 1-3; client-surface-e2e key checks)."""
from __future__ import annotations

import os

import gutil as g
from core import Fail, Skip, check


@check("isolation.unauthenticated_refused", "isolation")
def unauth(ctx):
    """No key, or a garbage key, on /v1/sandboxes -> 401 (e2e-deep 1-2)."""
    code, _ = g.raw(ctx, "GET", "/v1/sandboxes", auth=False)
    if code != 401:
        raise Fail(f"no key -> {code}, wanted 401")
    code, _ = g.raw(ctx, "GET", "/v1/sandboxes", auth=False,
                    headers={"Authorization": "Bearer thisisnotatoken-deadbeef"})
    if code != 401:
        raise Fail(f"garbage key -> {code}, wanted 401")


@check("isolation.internal_routes_hidden", "isolation")
def internal_hidden(ctx):
    """/internal/* refuses a tenant key (401|403|404), never 200 (e2e-deep 3)."""
    for path in ("/internal/hosts/foo/heartbeat", "/internal/admin/config/limits.org_max_heavy_inflight"):
        code, body = g.raw(ctx, "GET", path)
        if code in (200, 201, 204) or code >= 500:
            raise Fail(f"tenant key on {path} -> {code}: {body[:120]!r}")


@check("isolation.cross_org_refused", "isolation")
def cross_org(ctx):
    """Another org's key cannot read, exec in or delete this org's sandbox (404|403).
    Needs a second org's key: GIGA_OTHER_KEY or target meta other_key_file."""
    other = os.environ.get("GIGA_OTHER_KEY")
    path = ctx.t.meta.get("other_key_file")
    if not other and path and os.path.exists(os.path.expanduser(path)):
        other = open(os.path.expanduser(path)).read().strip()
    if not other:
        raise Skip("no second-org key (GIGA_OTHER_KEY or meta.other_key_file)")
    sid, _ = ctx.create()
    hdr = {"Authorization": f"Bearer {other}"}
    for method, path, data in (("GET", f"/v1/sandboxes/{sid}", None),
                               ("POST", f"/v1/sandboxes/{sid}/exec", b'{"cmd":"echo pwned"}'),
                               ("DELETE", f"/v1/sandboxes/{sid}", None)):
        code, body = g.raw(ctx, method, path, data=data, auth=False,
                           headers={**hdr, "Content-Type": "application/json"})
        if code not in (403, 404):
            raise Fail(f"other org {method} {path} -> {code}: {body[:120]!r}")
    if g.state_of(ctx, sid) != "running":
        raise Fail("the sandbox is no longer running after the other org's DELETE")
