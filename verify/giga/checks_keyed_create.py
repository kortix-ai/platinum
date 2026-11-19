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

The `named` checks send the shape Kortix sends: a key, a `name` and a template by
name. Prod had 0 of 93 such creates in keyed_wave on 2026-11-07, so the checks above
never covered that traffic. Both shapes are valid and both stay tested.
"""
from __future__ import annotations

import base64
import concurrent.futures as cf
import hashlib
import os
import time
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


def box_name():
    return f"giga-keyed-{uuid.uuid4().hex[:10]}"


def name_refused(code, b):
    return code == 409 and isinstance(b, dict) and b.get("code") == "name_taken"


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


@check("lifecycle.keyed_create_large_env", "lifecycle")
def keyed_create_large_env(ctx):
    """A keyed create carrying Kortix's env size: two ~90 KB values of incompressible
    base64, as KORTIX_COMPILED_AGENT_CONFIG_GZ_0/_1 are (~180 KB on every Kortix
    create, 2026-11-08). The box boots with both values intact inside it, and the
    key replays to the same box. That statement is the one a new database socket's
    TCP window used to stall (the warm-up's window primer, warm_pad_bytes)."""
    vals = {f"GIGA_BIG_ENV_{i}": base64.b64encode(os.urandom(67 * 1024)).decode() for i in range(2)}
    body = {**ctx.create_body(), "env": vals}
    key = key_for("large-env")
    sid = first(ctx, body, key)
    ctx.time("keyed_large_env_create", ctx.timings["keyed_create"][-1])
    ctx.metric("large_env_bytes", sum(len(v) for v in vals.values()))
    for k, v in vals.items():
        out, _, _ = ctx.exec(sid, f"printenv {k} | md5sum | cut -c1-32")
        want = hashlib.md5((v + "\n").encode()).hexdigest()
        if out.strip() != want:
            raise Fail(f"{k} ({len(v)} bytes) arrived as md5 {out.strip()!r}, sent {want}")
    same_box(ctx, body, key, sid)
    ctx.delete(sid)


@check("lifecycle.large_env_repeat_values", "lifecycle")
def large_env_repeat_values(ctx):
    """Two boxes carrying the SAME two ~90 KB values, as every Kortix box carries
    KORTIX_COMPILED_AGENT_CONFIG_GZ_0/_1 (2 distinct values across 101 boxes,
    2026-11-08), and one value of their own each. The control plane hands the
    second box its big values from its value cache, by hash (hostCommandEnv.ts),
    so both boxes must boot with every value intact and their own value, never
    the other box's; a stop and start of the second brings the same env back."""
    import gutil as g
    shared = {f"GIGA_REPEAT_ENV_{i}": base64.b64encode(os.urandom(67 * 1024)).decode() for i in range(2)}
    md5 = lambda v: hashlib.md5((v + "\n").encode()).hexdigest()

    def env_intact(sid, env, when):
        for k, v in env.items():
            out, _, _ = ctx.exec(sid, f"printenv {k} | md5sum | cut -c1-32")
            if out.strip() != md5(v):
                raise Fail(f"{when}: {k} ({len(v)} bytes) arrived as md5 {out.strip()!r}, sent {md5(v)}")

    boxes = []
    for n in ("first", "second"):
        env = {**shared, "GIGA_REPEAT_ENV_OWN": f"{n}-{uuid.uuid4().hex}"}
        sid = first(ctx, {**ctx.create_body(), "env": env}, key_for(f"repeat-env-{n}"))
        ctx.time(f"repeat_env_create_{n}", ctx.timings["keyed_create"][-1])
        env_intact(sid, env, f"{n} box")
        boxes.append((sid, env))
    ctx.metric("repeat_env_bytes", sum(len(v) for v in shared.values()))
    sid, env = boxes[1]
    g.stop(ctx, sid)
    t0 = time.monotonic()
    g.start(ctx, sid)
    ctx.time("repeat_env_start", (time.monotonic() - t0) * 1000)
    env_intact(sid, env, "second box after stop and start")
    for sid, _ in boxes:
        ctx.delete(sid)


@check("lifecycle.create_named_unkeyed", "lifecycle")
def create_named_unkeyed(ctx):
    """An unkeyed create with a name and template by name boots, refuses a taken
    name with 409 name_taken, and refuses an unknown template with 404."""
    body = ctx.create_body(name=box_name())
    ctx.reserve()
    code, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"unkeyed named create -> HTTP {code}: {str(b)[:200]}")
    sid = b["id"]
    ctx.adopt(sid)
    ctx.metric("unkeyed_named_sandbox", sid)
    ctx.time("unkeyed_named_create", ms)
    ctx.wait_state(sid, {"running"}, timeout=180)
    alive(ctx, sid)
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180)
    if not name_refused(code, b):
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        raise Fail(f"unkeyed taken name -> HTTP {code}: {str(b)[:160]}")
    missing = {**body, "name": box_name(), "template": "giga-missing-" + uuid.uuid4().hex}
    code, b, _ = ctx.req("POST", "/v1/sandboxes", missing, timeout=180)
    if code != 404:
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        raise Fail(f"unkeyed unknown template -> HTTP {code}: {str(b)[:160]}")
    ctx.delete(sid)


@check("lifecycle.keyed_create_named", "lifecycle")
def keyed_create_named(ctx):
    """A keyed create with a name and a template by name makes a working box and replays to it; the
    key with another body is refused 422; another key with that name is refused 409 name_taken."""
    key = key_for("named")
    body = ctx.create_body(name=box_name())
    sid = first(ctx, body, key)
    alive(ctx, sid)
    same_box(ctx, body, key, sid)
    other = {**body, "metadata": {**body["metadata"], "other_body": "1"}}
    code, b, _ = post(ctx, other, key)
    if code != 422 or (b or {}).get("code") != "idempotency_key_reused":
        raise Fail(f"same key, other body -> HTTP {code}: {str(b)[:160]}")
    code, b, _ = post(ctx, body, key_for("named-other"))
    if not name_refused(code, b):
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        raise Fail(f"another key with a taken name -> HTTP {code}: {str(b)[:160]}")
    ctx.delete(sid)


@check("lifecycle.keyed_create_named_race", "lifecycle")
def keyed_create_named_race(ctx):
    """Six creates of one name under six keys make one box: one caller gets it and five are refused
    409 name_taken. The unique index decides this race; the keyed path's name read does not."""
    body = ctx.create_body(name=box_name())
    keys = [key_for("named-race") for _ in range(6)]
    ctx.reserve()
    with cf.ThreadPoolExecutor(6) as ex:
        answers = list(ex.map(lambda k: post(ctx, body, k), keys))
    ids = {b.get("id") for _, b, _ in answers if isinstance(b, dict) and b.get("id")}
    for sid in ids:
        ctx.adopt(sid)  # a second box, if the race made one, must not leak
    if len(ids) != 1:
        raise Fail(f"six racing creates of one name made {len(ids)} boxes: {sorted(ids)}")
    refused = sum(1 for code, b, _ in answers if name_refused(code, b))
    if refused != 5:
        raise Fail(f"{refused} of 5 losers were refused name_taken: {[(c, str(b)[:80]) for c, b, _ in answers]}")
    sid = next(iter(ids))
    ctx.metric("keyed_sandbox", sid)
    ctx.wait_state(sid, {"running"}, timeout=180)
    alive(ctx, sid)
    ctx.delete(sid)


def named_mounted(ctx, field):
    _, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("keyed-named")
            must_put(ctx, made["name"], "/users/42/seed.txt", b"keyed-seed")
            key = key_for("named-mount")
            body = ctx.create_body(template=tpl, name=box_name(),
                                   volumes={"/data": {"volume": made[field], "subdir": "/users/42"}})
            sid = first(ctx, body, key)
            out, _, _ = ctx.exec(sid, "cat /data/seed.txt")
            if out.strip() != "keyed-seed":
                raise Fail(f"the keyed box reads {out.strip()!r} at its sub-path mount")
            same_box(ctx, body, key, sid)
        finally:
            vols.cleanup()


@check("volume.deep.keyed_create_named_mounted", "volume", cost="heavy")
def keyed_create_named_mounted(ctx):
    """A keyed, named create by template name mounting a volume by id at a sub-path sees the folder
    and replays to the same box."""
    named_mounted(ctx, "id")


@check("volume.deep.keyed_create_named_mounted_by_name", "volume", cost="heavy")
def keyed_create_named_mounted_by_name(ctx):
    """The same with the volume by name: which of the two Kortix sends is not known, and only a
    mount by id can take the mounted wave's id-only branch."""
    named_mounted(ctx, "name")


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
