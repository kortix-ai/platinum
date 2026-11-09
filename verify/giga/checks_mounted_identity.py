"""Mounted create identity: exercise boot, actor-key replay and live name refusal.

The real-DB integration test discriminates INSERT-time arbitration from the old
advisory read wave; this live check preserves its externally observable contract.
It does not measure database round trips or claim a deployed latency reduction.
"""
from __future__ import annotations

import uuid

import gutil as g
from checks_deep_volumes import Vols, mount_of, wait_mounted
from core import Fail, check


@check("volume.mounted_identity_key_replay", "volume", cost="heavy")
def mounted_identity_key_replay(ctx):
    with g.VOLUME_LOCK:
        vols = Vols(ctx)
        try:
            volume, _ = vols.make("identity")
            for keyed in (False, True):
                name = "giga-identity-" + uuid.uuid4().hex[:12]
                body = ctx.create_body(name=name, volumes={"/data": {"volume": volume}})
                headers = {"Idempotency-Key": "giga-identity-" + uuid.uuid4().hex} if keyed else {}
                ctx.reserve()
                code, answer, elapsed = ctx.req("POST", "/v1/sandboxes", body, headers=headers, timeout=180)
                sid = answer.get("id") if isinstance(answer, dict) else None
                if sid:
                    ctx.adopt(sid)
                if code not in (200, 201, 202) or not sid:
                    raise Fail(f"mounted keyed={keyed} create -> {code}: {str(answer)[:180]}")
                ctx.time("mounted_keyed_create" if keyed else "mounted_unkeyed_create", elapsed)
                ctx.wait_state(sid, {"running"}, timeout=180)
                mount = mount_of(ctx, sid, "/data")
                if not mount or mount.get("read_only"):
                    raise Fail(f"mounted keyed={keyed} /data missing or read-only: {mount}")
                wait_mounted(ctx, sid, mount["id"])
                token = uuid.uuid4().hex
                got, rc, _ = ctx.exec(sid, f"printf '{token}' > /data/identity-probe && cat /data/identity-probe", check_rc=False)
                if rc != 0 or got.strip() != token:
                    raise Fail(f"mounted keyed={keyed} write/read failed: rc={rc} {got[:100]}")
                code, replay, _ = ctx.req("POST", "/v1/sandboxes", body, headers=headers, timeout=180)
                if keyed:
                    if code != 200 or not isinstance(replay, dict) or replay.get("id") != sid:
                        if isinstance(replay, dict) and replay.get("id") and replay["id"] != sid:
                            ctx.adopt(replay["id"])
                        raise Fail(f"mounted key replay -> {code}: {str(replay)[:180]}")
                elif code != 409 or not isinstance(replay, dict) or replay.get("code") != "name_taken":
                    if isinstance(replay, dict) and replay.get("id") and replay["id"] != sid:
                        ctx.adopt(replay["id"])
                    raise Fail(f"mounted taken name -> {code}: {str(replay)[:180]}")
                ctx.delete(sid)
        finally:
            vols.cleanup()
