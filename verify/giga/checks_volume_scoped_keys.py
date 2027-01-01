"""API keys confined to named volumes (`volume:<id>` scope, PR #4424), as a client sees them: a key
minted for one volume lists only it, writes it, and is refused on another volume over REST and over
the volume S3 API, which takes the same refusal because S3 calls run as the key."""
from __future__ import annotations

from checks_deep_account import Undo, call, mint
from checks_deep_volumes import _VOL, Vols
from checks_volume_s3 import _code, _signer
from core import Fail, Skip, check


@check("volume.scoped_keys", "volume", kind="correctness", cost="light", needs=("fleet",))
def volume_scoped_keys(ctx):
    """Two volumes; a key minted with volumes:write + volume:<first name> (stored as its id). With it:
    GET /v1/volumes lists the first only, a file write to the first is 2xx, DELETE of the second and a
    file write to it are 403; its S3 credential's ListBuckets names the first and not the second and a
    PutObject to the second is AccessDenied. The eval key still lists both buckets."""
    code, cred, _ = ctx.req("POST", "/v1/volumes/s3-credentials", {})
    if code == 404 and ctx.req("GET", "/v1/volumes?limit=1")[0] == 404:
        raise Skip(f"volumes are not enabled for this org on {ctx.t.name}")
    if code == 400:
        raise Skip("the eval credential is not an API key; keys are minted from one")
    if code != 200 or not isinstance(cred, dict) or not cred.get("secret_access_key"):
        raise Fail(f"s3-credentials -> {code}: {str(cred)[:160]}")
    bad = []
    with _VOL, Undo(ctx) as undo:
        vols = Vols(ctx)
        try:
            a, made_a = vols.make("scopeka", type=None)
            b, _ = vols.make("scopekb", type=None)
            _, token, minted, _ = mint(ctx, undo, "volume-scope", scopes=("volumes:write", f"volume:{a}"))
            if minted.get("scopes") != ["volumes:write", f"volume:{made_a.get('id')}"]:
                bad.append(f"minted scopes {minted.get('scopes')}, wanted the volume's id")
            code, lst, _ = call(ctx, "GET", "/v1/volumes?limit=200", key=token)
            names = sorted(v.get("name") for v in (lst or {}).get("volumes", [])) if isinstance(lst, dict) else lst
            if code != 200 or names != [a]:
                bad.append(f"list with the scoped key -> {code} {names}, wanted [{a}]")
            hdr = {"Content-Type": "application/octet-stream"}
            code, _, _ = call(ctx, "PUT", f"/v1/volumes/{a}/files/content?path=/ok.txt", key=token, data=b"ok", headers=hdr)
            if code not in (200, 201):
                bad.append(f"write to its own volume -> {code}")
            for method, path, data in (("PUT", f"/v1/volumes/{b}/files/content?path=/no.txt", b"no"), ("DELETE", f"/v1/volumes/{b}", None)):
                code, body, _ = call(ctx, method, path, key=token, data=data, headers=hdr if data else None)
                if code != 403:
                    bad.append(f"{method} {path} with the scoped key -> {code} {str(body)[:120]}, wanted 403")
            code, scred, _ = call(ctx, "POST", "/v1/volumes/s3-credentials", {}, key=token)
            if code != 200 or not isinstance(scred, dict):
                raise Fail(f"s3-credentials with the scoped key -> {code}: {str(scred)[:160]}")
            s3 = _signer(ctx, scred["access_key_id"], scred["secret_access_key"])
            code, body, _ = s3("GET", "/")
            if code != 200 or f"<Name>{a}</Name>".encode() not in body or f"<Name>{b}</Name>".encode() in body:
                bad.append(f"ListBuckets with the scoped key -> {code}, names {a}: {f'<Name>{a}</Name>'.encode() in body}, {b}: {f'<Name>{b}</Name>'.encode() in body}")
            code, body, _ = s3("PUT", f"/{b}/no.txt", b"no")
            if code != 403 or _code(body) != "AccessDenied":
                bad.append(f"PutObject to another bucket -> {code} {_code(body)}, wanted 403 AccessDenied")
            code, body, _ = _signer(ctx, cred["access_key_id"], cred["secret_access_key"])("GET", "/")
            if code != 200 or f"<Name>{b}</Name>".encode() not in body:
                bad.append(f"ListBuckets with the eval key -> {code}, missing {b}")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))
