"""The 39-operation public volume API (PR #4654), as a client sees it: the fields that replace the
earlier routes answer what those routes answer, and the earlier routes keep working with a
Deprecation header that names the replacement."""
from __future__ import annotations

import json
import uuid

from checks_deep_template import rq
from checks_deep_volumes import _VOL, Vols
from core import Fail, check


def _j(ctx, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    code, raw, hdrs = rq(ctx, method, path, data=data, headers={"Content-Type": "application/json"} if data else None)
    try:
        parsed = json.loads(raw or b"null")
    except ValueError:
        parsed = raw[:160]
    return code, parsed, hdrs


@check("volume.public_api", "volume", kind="correctness", cost="light", needs=("fleet",))
def volume_public_api(ctx):
    """POST /v1/volumes with if_exists "open" makes the volume (201), then opens it (200, same id), as PUT
    /v1/volumes/{name} does; that PUT answers 200 with `Deprecation: true` and `X-Pt-Replaced-By`, the POST
    with no Deprecation header. GET /v1/volumes?include=limits carries what GET /limits answers;
    GET /v1/volumes/{v}?include=usage,conversion,s3_config carries all three; include=bogus is 400.
    PATCH /v1/volumes/{v} with s3_config sets what GET /s3-config then reads back."""
    bad = []
    with _VOL:
        vols = Vols(ctx)
        try:
            name = f"giga-pubapi-{uuid.uuid4().hex[:8]}"
            code, made, hdrs = _j(ctx, "POST", "/v1/volumes", {"name": name, "type": "block", "if_exists": "open"})
            if code in (200, 201) and isinstance(made, dict) and made.get("id"):
                vols.names.append(made["id"])
            if code != 201 or not isinstance(made, dict) or made.get("name") != name:
                raise Fail(f"POST if_exists=open of a new name -> {code} {str(made)[:160]}, wanted 201")
            if hdrs.get("deprecation"):
                bad.append("POST /v1/volumes carries a Deprecation header")
            code, again, _ = _j(ctx, "POST", "/v1/volumes", {"name": name, "if_exists": "open"})
            if code != 200 or not isinstance(again, dict) or again.get("id") != made["id"]:
                bad.append(f"POST if_exists=open of a taken name -> {code} {str(again)[:120]}, wanted 200 with id {made['id']}")
            code, put, hdrs = _j(ctx, "PUT", f"/v1/volumes/{name}", {})
            if code != 200 or not isinstance(put, dict) or put.get("id") != made["id"]:
                bad.append(f"PUT /v1/volumes/{{name}} -> {code}, wanted 200 with the same id")
            if hdrs.get("deprecation") != "true" or "if_exists" not in (hdrs.get("x-pt-replaced-by") or ""):
                bad.append(f"PUT headers Deprecation={hdrs.get('deprecation')!r} X-Pt-Replaced-By={hdrs.get('x-pt-replaced-by')!r}")

            code, lim, _ = _j(ctx, "GET", "/v1/volumes/limits")
            code2, lst, _ = _j(ctx, "GET", "/v1/volumes?limit=1&include=limits")
            if code != 200 or code2 != 200 or not isinstance(lst, dict) or not isinstance(lst.get("limits"), dict):
                bad.append(f"limits -> {code}, list include=limits -> {code2} {str(lst)[:120]}")
            elif sorted(lst["limits"]) != sorted(lim) or lst["limits"].get("max_volumes") != lim.get("max_volumes"):
                bad.append(f"include=limits keys {sorted(lst['limits'])} != /limits keys {sorted(lim)}")

            code, det, _ = _j(ctx, "GET", f"/v1/volumes/{name}?include=usage,conversion,s3_config")
            if code != 200 or not isinstance(det, dict):
                bad.append(f"GET include=usage,conversion,s3_config -> {code} {str(det)[:120]}")
            else:
                for f in ("conversion", "s3_config"):
                    if f not in det:
                        bad.append(f"GET include=... has no {f}")
                if "scan" not in (det.get("usage") or {}):
                    bad.append(f"GET include=usage has no usage.scan: {str(det.get('usage'))[:120]}")
            code, body, _ = _j(ctx, "GET", f"/v1/volumes/{name}?include=bogus")
            if code != 400:
                bad.append(f"GET include=bogus -> {code} {str(body)[:120]}, wanted 400")

            cors = [{"allowed_origins": ["https://giga.example"], "allowed_methods": ["GET"]}]
            code, patched, _ = _j(ctx, "PATCH", f"/v1/volumes/{name}", {"s3_config": {"cors": cors}})
            if code != 200 or not isinstance(patched, dict) or not (patched.get("s3_config") or {}).get("cors"):
                bad.append(f"PATCH s3_config -> {code} {str(patched)[:160]}")
            code, cfg, _ = _j(ctx, "GET", f"/v1/volumes/{name}/s3-config")
            if code != 200 or not isinstance(cfg, dict) or cfg.get("cors") != (patched or {}).get("s3_config", {}).get("cors"):
                bad.append(f"GET /s3-config after PATCH -> {code} {str(cfg)[:160]}")
        finally:
            vols.cleanup()
    if bad:
        raise Fail("; ".join(bad))
