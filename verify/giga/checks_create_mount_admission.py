"""Named keyed creates with optional mounts keep their success/error contracts.

The live check proves public behavior, not which SQL group the server used.
Real-Postgres tests prove driver admission ordering and lock-timeout recovery;
bin/rt supplies the sequential database round-trip comparison.
"""
from __future__ import annotations

import uuid

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of, must_put, shared_template
from checks_keyed_create import alive, box_name, key_for, post, same_box
from core import Fail, check


@check("volume.deep.named_keyed_optional_create", "volume", kind="correctness", cost="heavy")
def named_keyed_optional_create(ctx):
    """An admitted optional disk contains its bytes; an absent optional disk
    cannot cancel that create; the same absent disk required is refused 404.
    Replaying the successful keyed body returns the original working sandbox.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("optional-admission")
            must_put(ctx, made["name"], "/seed.txt", b"optional-admission-42")
            missing = "giga-absent-" + uuid.uuid4().hex[:12]
            body = ctx.create_body(template=template, name=box_name(), volumes={
                "/data": {"volume": made["id"], "required": False},
                "/absent": {"volume": missing, "required": False},
            })
            key = key_for("optional-admission")
            ctx.reserve()
            code, info, ms = post(ctx, body, key)
            if code not in (200, 201, 202) or not isinstance(info, dict) or not info.get("id"):
                raise Fail(f"optional create -> {code}: {str(info)[:200]}")
            sid = info["id"]
            ctx.adopt(sid)
            ctx.metric("keyed_sandbox", sid)
            ctx.time("keyed_optional_create", ms)
            failures = info.get("volume_mount_failures") or []
            if not any(f.get("mount_path") == "/absent" and f.get("code") == "volume_not_found"
                       for f in failures):
                raise Fail(f"absent optional disk lost its create refusal: {str(info)[:300]}")
            ctx.wait_state(sid, {"running"}, timeout=180)
            g.until(lambda: (mount_of(ctx, sid, "/data") or {}).get("state") == "mounted",
                    90, 1, "healthy optional disk mounted")
            out, _, _ = ctx.exec(sid, "cat /data/seed.txt")
            if out.strip() != "optional-admission-42":
                raise Fail(f"optional disk has wrong bytes: {out!r}")
            same_box(ctx, body, key, sid)
            alive(ctx, sid)
            required = ctx.create_body(template=template, name=box_name(), volumes={
                "/absent": {"volume": missing, "required": True},
            })
            code, refused, _ = ctx.req("POST", "/v1/sandboxes", required, timeout=180,
                                       headers={"Idempotency-Key": key_for("required-absent")})
            if code in (200, 201, 202) and isinstance(refused, dict) and refused.get("id"):
                ctx.adopt(refused["id"])
            if code != 404 or not isinstance(refused, dict) or refused.get("code") != "volume_not_found":
                raise Fail(f"absent required disk -> {code}: {str(refused)[:200]}")
            alive(ctx, sid)
        finally:
            vols.cleanup()
