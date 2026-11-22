"""A volume's connected bucket (docs/volumes.md "Connect your own bucket"): what a caller sees from
the live API without a bucket of their own. Test connection refuses endpoints that are not on the
public internet (metadata, loopback, a name that resolves to loopback, plain http) with
source_endpoint_not_allowed and never echoes the secret; a create whose bucket is refused creates
no volume; a preset's endpoint cannot be replaced; keys a public S3 endpoint rejects come back as
source_access_denied (or source_bucket_not_found) and never as a 5xx.

The import and export runs themselves need a customer's bucket and keys, which a lane does not
have; they are covered by apps/api/src/vol/source/routes.int.test.ts and the rig.
"""
from __future__ import annotations

import json
import uuid

from core import Fail, Skip, check

SECRET = "giga-not-a-real-secret-0000"


def _src(**over):
    return {"provider": "custom", "endpoint": "https://s3.example.com", "bucket": "giga-source-probe", "prefix": "giga/",
            "access_key_id": "GIGANOTAKEY", "secret_access_key": SECRET, **over}


@check("volume.source.endpoint_guard_and_errors", "volume")
def endpoint_guard_and_errors(ctx):
    """Internal endpoints refused, secret never echoed, a refused create makes nothing, errors are named."""
    bad = []

    def probe(what, src, statuses, codes):
        code, body, _ = ctx.req("POST", "/v1/volumes/sources/test", {"source": src}, retry_503=False)
        if code == 404 and not isinstance(body, dict):
            raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
        text = json.dumps(body) if not isinstance(body, (bytes, bytearray)) else body.decode(errors="replace")
        if SECRET in text:
            bad.append(f"{what}: the answer echoes the secret")
        c = body.get("code") if isinstance(body, dict) else None
        if code >= 500 or code == 0:
            bad.append(f"{what}: HTTP {code} {text[:120]}")
        elif code not in statuses or c not in codes:
            bad.append(f"{what}: {code} {c!r}, wanted {sorted(statuses)} {sorted(codes)}")
        return code, c

    for what, ep in [("metadata address", "https://169.254.169.254"), ("loopback", "https://127.0.0.1"),
                     ("name resolving to loopback", "https://localhost"), ("v4-mapped loopback", "https://[::ffff:127.0.0.1]"),
                     ("plain http", "http://s3.example.com")]:
        probe(what, _src(endpoint=ep), {400}, {"source_endpoint_not_allowed"})
    probe("preset endpoint swap", _src(provider="aws", endpoint="https://evil.example"), {400}, {"bad_request"})
    probe("unsafe prefix", _src(prefix="../up"), {400}, {"bad_request"})

    # Public S3 with keys it does not know: refused by the bucket, named, never a 5xx.
    code, c = probe("unknown keys on a public endpoint", {"provider": "aws", "region": "us-east-1", "bucket": f"giga-src-{uuid.uuid4().hex[:12]}",
                                                         "access_key_id": "AKIAGIGANOTAREALKEY0", "secret_access_key": SECRET},
                    {403, 404, 502}, {"source_access_denied", "source_bucket_not_found", "source_unreachable"})
    if c == "source_unreachable":
        ctx.note("the control plane could not reach the public endpoint (no egress on this target); the named refusal is still checked")

    # A create whose bucket is refused leaves no volume behind.
    name = f"giga-src-{uuid.uuid4().hex[:8]}"
    code, body, _ = ctx.req("POST", "/v1/volumes", {"name": name, "source": _src(endpoint="https://169.254.169.254")}, retry_503=False)
    if code != 400 or (body or {}).get("code") != "source_endpoint_not_allowed":
        bad.append(f"create with an internal endpoint: {code} {str(body)[:120]}")
    code, _, _ = ctx.req("GET", f"/v1/volumes/{name}")
    if code != 404:
        bad.append(f"a refused create left volume {name} behind (GET -> {code})")
        ctx.req("DELETE", f"/v1/volumes/{name}?missing_ok=true")

    if bad:
        raise Fail("; ".join(bad))
