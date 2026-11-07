"""Keyed creates: one Idempotency-Key is one sandbox, however often or however
concurrently it is sent.

A keyed create takes its own path on the wire: the reserved host's CID probe and
facts go out behind the key lookup (#3021). It takes that path only with no `name`
in the body, a token that is not an admin's and a template not pinned to a host, so
these bodies carry no name. A mounted create by template id sends its caps and
routing reads early (#3025), and one by volume id too opens the whole mount in
that wave (#3041), so the mounted body names both by id. A pass here does not prove
any of these paths ran: the `keyed_sandbox` metric names the box, and its
[create-timing] line on the control plane says what it did (keyed_wave, mount_wave,
route_wave, opening_wave).
"""
from __future__ import annotations

import concurrent.futures as cf
import uuid

from checks_deep_volumes import _VOL, Vols, must_put, shared_template
from core import Fail, check


def key_for(tag):
    return f"giga-{tag}-{uuid.uuid4().hex}"


def post(ctx, body, key):
    return ctx.req("POST", "/v1/sandboxes", body, timeout=180, headers={"Idempotency-Key": key})


def first(ctx, body, key):
    """The create that makes the box; running when it returns."""
    ctx.reserve()
    code, b, ms = post(ctx, body, key)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"keyed create -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    ctx.metric("keyed_sandbox", b["id"])
    ctx.time("keyed_create", ms)
    ctx.wait_state(b["id"], {"running"}, timeout=180)
    return b["id"]


def same_box(ctx, body, key, sid):
    code, b, _ = post(ctx, body, key)
    if code != 200 or not isinstance(b, dict) or b.get("id") != sid:
        raise Fail(f"replay -> HTTP {code}, id {(b or {}).get('id')!r}, wanted 200 and {sid}: {str(b)[:160]}")


def alive(ctx, sid):
    out, _, _ = ctx.exec(sid, "echo keyed-$((6*7))")
    if out.strip() != "keyed-42":
        raise Fail(f"exec on {sid} printed {out.strip()!r}")


@check("lifecycle.keyed_create_replay", "lifecycle")
def keyed_create_replay(ctx):
    """A keyed create makes a working box; the same key and body answers that box; the same key with
    another body is refused 422 idempotency_key_reused."""
    key = key_for("replay")
    body = ctx.create_body()
    sid = first(ctx, body, key)
    alive(ctx, sid)
    same_box(ctx, body, key, sid)
    other = {**body, "metadata": {**body["metadata"], "other_body": "1"}}
    code, b, _ = post(ctx, other, key)
    if code != 422 or (b or {}).get("code") != "idempotency_key_reused":
        raise Fail(f"same key, other body -> HTTP {code}: {str(b)[:160]}")
    ctx.delete(sid)


@check("lifecycle.keyed_create_race", "lifecycle")
def keyed_create_race(ctx):
    """Six creates racing on one key make one box, and every caller is answered with its id."""
    key = key_for("race")
    body = ctx.create_body()
    ctx.reserve()
    with cf.ThreadPoolExecutor(6) as ex:
        answers = list(ex.map(lambda _: post(ctx, body, key), range(6)))
    ids = {b.get("id") for _, b, _ in answers if isinstance(b, dict) and b.get("id")}
    for sid in ids:
        ctx.adopt(sid)  # also a second box, if the race made one: it must not leak
    bad = [(code, str(b)[:120]) for code, b, _ in answers if code not in (200, 201, 202)]
    if bad:
        raise Fail(f"{len(bad)} of 6 racing creates failed: {bad[:2]}")
    if len(ids) != 1:
        raise Fail(f"six racing creates on one key made {len(ids)} boxes: {sorted(ids)}")
    sid = next(iter(ids))
    ctx.metric("keyed_sandbox", sid)
    ctx.wait_state(sid, {"running"}, timeout=180)
    alive(ctx, sid)
    ctx.delete(sid)


@check("volume.deep.keyed_create_mounted", "volume", cost="heavy")
def keyed_create_mounted(ctx):
    """A keyed create with a sub-path mount sees the folder and replays to the same box; a second
    create shares the volume at node level and runs beside it."""
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, made = vols.make("keyed")
            must_put(ctx, v, "/users/42/seed.txt", b"keyed-seed")
            key = key_for("mount")
            body = ctx.create_body(template=tid, volumes={"/data": {"volume": made["id"], "subdir": "/users/42"}})
            a = first(ctx, body, key)
            out, _, _ = ctx.exec(a, "cat /data/seed.txt")
            if out.strip() != "keyed-seed":
                raise Fail(f"the keyed box reads {out.strip()!r} at its sub-path mount")
            same_box(ctx, body, key, a)
            b, _ = ctx.create(template=tpl, volumes={"/data": {"volume": v, "required": False, "share": "node"}})
            ctx.wait_state(b, {"running"}, timeout=180)
            alive(ctx, b)
        finally:
            vols.cleanup()
