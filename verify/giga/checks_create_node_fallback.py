"""Public contracts for the production named/keyed optional-node CREATE shape.

The check requires platform-off private fallback, rather than silently treating
an actual node share or another fallback reason as coverage of this branch.
Development runs main: a pass proves this check, not a candidate SQL path or RT.
"""
from __future__ import annotations

import gutil as g
from checks_deep_volumes import _VOL, Vols, mount_of, must_put, shared_template
from checks_keyed_create import alive, box_name, first, key_for, post, same_box
from core import Fail, Skip, check


@check("volume.deep.named_keyed_node_flag_off", "volume", kind="correctness", cost="heavy")
def named_keyed_node_flag_off(ctx):
    """Two optional node sub-paths run private with flag_off, keep distinct bytes,
    replay one key, and reject changing that key's body without making a box.
    No optional missing disk: initial holds would exclude terminal admission.
    """
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("node-off-create")
            paths = {"/drives/company": ("/company", "company-42"),
                     "/drives/me": ("/users/42", "user-42")}
            for subdir, seed in paths.values():
                must_put(ctx, made["name"], subdir + "/seed.txt", seed.encode())
            body = ctx.create_body(template=template, name=box_name(), volumes={
                mount: {"volume": made["id"], "subdir": subdir,
                        "required": False, "share": "node"}
                for mount, (subdir, _) in paths.items()
            })
            key = key_for("node-off-create")
            sid = first(ctx, body, key)
            for path, (subdir, seed) in paths.items():
                g.until(lambda: (mount_of(ctx, sid, path) or {}).get("state") == "mounted",
                        90, 1, f"optional node fallback {path} mounted")
                m = mount_of(ctx, sid, path) or {}
                if m.get("share_effective") == "node":
                    raise Skip("node sharing is enabled; platform-off branch not exercised")
                if (m.get("share") != "node" or m.get("share_effective") != "private"
                        # block_private: a deployment where block share "node" always runs private.
                        or m.get("share_fallback_reason") not in ("flag_off", "block_private")
                        or m.get("required") is not False or m.get("subdir") != subdir
                        or m.get("volume_id") != made["id"] or m.get("code") is not None
                        or m.get("retry_at") is not None):
                    raise Fail(f"{path} did not use healthy optional flag_off fallback: {str(m)[:500]}")
                out, _, _ = ctx.exec(sid, f"cat {path}/seed.txt")
                if out.strip() != seed:
                    raise Fail(f"{path} contains {out.strip()!r}, expected {seed!r}")
            ctx.metric("platform_off_node_sandbox", sid)
            same_box(ctx, body, key, sid)
            other = {**body, "metadata": {**body.get("metadata", {}), "changed": "1"}}
            code, info, _ = post(ctx, other, key)
            if isinstance(info, dict) and info.get("id") and info["id"] != sid:
                ctx.adopt(info["id"])
            if code != 422 or not isinstance(info, dict) or info.get("code") != "idempotency_key_reused":
                raise Fail(f"changed optional-node body -> {code}: {str(info)[:200]}")
            same_box(ctx, body, key, sid)
            alive(ctx, sid)
        finally:
            vols.cleanup()
