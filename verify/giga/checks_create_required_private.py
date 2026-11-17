"""Required/private legacy-array CREATE contracts for the Kortix request shape.

Live Dev exercises public behavior on main, not candidate round-trip savings.
Real-Postgres tests cover terminal rollback; bin/rt measures dependency removal.
"""
from __future__ import annotations

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of, must_put, shared_template
from checks_keyed_create import alive, box_name, first, key_for, post, same_box
from core import Fail, check


@check("volume.deep.named_keyed_required_private_create", "volume", kind="correctness", cost="heavy")
def named_keyed_required_private_create(ctx):
    """Named/keyed waited CREATE mounts one drive at two legacy-array subpaths,
    omitting share/required. Defaults remain required/private, bytes stay distinct,
    replay returns one box, and changing the keyed body is refused.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("required-private")
            paths = {"/drive/company": ("Company", "company-required-42"),
                     "/drive/me": ("Users/probe", "user-required-42")}
            for subdir, seed in paths.values():
                must_put(ctx, made["name"], "/" + subdir + "/seed.txt", seed.encode())
            body = ctx.create_body(template=template, name=box_name(), volumes=[
                {"volume_id": made["id"], "mount_path": mount, "subpath": "/" + subdir}
                for mount, (subdir, _) in paths.items()
            ])
            key = key_for("required-private")
            sid = first(ctx, body, key)
            for path, (subdir, seed) in paths.items():
                # Validate the very row that satisfied the poll: a redundant
                # GET can fail transiently after a successful mounted read.
                def mounted():
                    row = mount_of(ctx, sid, path)
                    return row if row and row.get("state") == "mounted" else None
                m = g.until(mounted, 90, 1, f"required private {path} mounted")
                if (m.get("required") is not True or m.get("volume_id") != made["id"]
                        or m.get("subdir") != "/" + subdir or m.get("share") != "private"
                        or m.get("share_effective") != "private" or m.get("share_fallback_reason") is not None
                        or m.get("code") is not None or m.get("retry_at") is not None):
                    raise Fail(f"{path} lost required/private legacy defaults: {str(m)[:500]}")
                out, _, _ = ctx.exec(sid, f"cat {path}/seed.txt")
                if out.strip() != seed:
                    raise Fail(f"{path} contains {out.strip()!r}, expected {seed!r}")
            ctx.metric("required_private_sandbox", sid)
            same_box(ctx, body, key, sid)
            other = {**body, "metadata": {**body.get("metadata", {}), "changed": "1"}}
            code, info, _ = post(ctx, other, key)
            if isinstance(info, dict) and info.get("id") and info["id"] != sid:
                ctx.adopt(info["id"])
            if code != 422 or not isinstance(info, dict) or info.get("code") != "idempotency_key_reused":
                raise Fail(f"changed required-private body -> {code}: {str(info)[:200]}")
            same_box(ctx, body, key, sid)
            alive(ctx, sid)
        finally:
            vols.cleanup()
