"""A burst of one org's creates reserves each create's host once with its reservations set-wise (apps/api/src/scheduler.ts reservationSetwise).

Each create of a burst reserves the host its rank read chose. With createGateBatch the reservations of one host that
queue behind two in flight go out together (one pick with placement.reserve_pick_once, then one apply per
reservation); with createReserveSetwise those applies are ONE statement that walks the reservations in order against
the room the host row has. That it answers each reservation exactly what the per-reservation applies answer (capacity
edges, overcommit ratios, RAM factors, GPU hosts, failed gates, concurrent batches on one host) is proven against a real
database by apps/api/src/scheduler.reserveSetwise.int.test.ts and through the create route by
apps/api/src/api/sandboxes.gateBatch.int.test.ts; this check is the live test: a burst through the deployed API is
placed whole, each create on a host once, it runs, and the reservations really went set-wise.

With the operator key (meta.admin_key_file) the check turns the path on for ITS OWN ORG only (PATCH
/internal/admin/org-overrides/<org>: createGateBatch, createReserveSetwise and schedBurstSpread true; no other org's
creates change), and the two global placement settings the path needs (placement.reserve_pick_once,
placement.reserve_before_spawn_tx) when they are not on already. It waits 45 s for every control-plane process's
config refresh, sends 18 creates at once in the smallest shape, waits for each to run and runs one exec in each, then
puts every setting back, pass or fail.

It fails when a create is refused or fails, does not run, when two creates answer one id, or when an exec does not
answer. It reads /metrics several times before and after the burst; each answer comes from one control-plane process,
named by the instance label of platinum_create_reserve_setwise_batches_total, and only reads of one process are
compared. It fails when a process's reservation batch failures rose, or when a process sent batches of two or more
reservations during the burst and none of them went set-wise. When no process was read both before and after with a
batch of the burst, it says so in a note: the burst passed, the path was not observed.

On production it never changes a setting: it runs as-is. Without the operator key, or on an API that has no such flag
yet, it runs AS-IS: the same burst, settings untouched, which must still be placed whole. Every sandbox is deleted.
"""
from __future__ import annotations

import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor

from core import Fail, check, request_pause

FEATURE_KEY = "flags.create_reserve_setwise"
GLOBAL_KEYS = ("placement.reserve_pick_once", "placement.reserve_before_spawn_tx")
ORG_FIELDS = ("createGateBatch", "createReserveSetwise", "schedBurstSpread")
BURST = 18           # under the per-IP spawn burst of 20
SETTLE_S = 45        # app_config refreshes every 20 s on every control-plane process
READS = 8            # /metrics reads before and after: each answers from one process behind the shared port


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _as(admin):
    return {"Authorization": f"Bearer {admin}"}


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _rows(ctx, admin):
    """{key: row} of GET /internal/admin/config.json ({key, value, source}) for the keys this check reads."""
    code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(b)[:160]}")
    want = (FEATURE_KEY, *GLOBAL_KEYS)
    return {r["key"]: r for r in b.get("config") or [] if isinstance(r, dict) and r.get("key") in want}


def _undo_global(ctx, admin, key, row):
    """The undo of turning `key` on, made BEFORE the PUT: a PUT that commits but whose answer is lost goes back too."""
    stored = row.get("value") if row.get("source") == "db" else None

    def undo():
        if stored is None:
            c2, b2, _ = ctx.req("DELETE", f"/internal/admin/config/{key}", timeout=30, retry_503=False, headers=_as(admin))
        else:
            c2, b2, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": stored}, timeout=30, retry_503=False,
                                headers=_as(admin))
        if c2 != 200:
            raise Fail(f"restoring {key} -> {c2}: {str(b2)[:160]}")
    return undo


def _patch_org(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, timeout=30, retry_503=False,
                         headers=_as(admin))
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _undo_org(ctx, admin, org, old):
    """Puts each of ORG_FIELDS back as the org's entry had it before the PATCH: its old boolean, or unset."""
    old = old if isinstance(old, dict) else {}

    def undo():
        keep = {f: old[f] for f in ORG_FIELDS if isinstance(old.get(f), bool)}
        drop = [f for f in ORG_FIELDS if f not in keep]
        _patch_org(ctx, admin, org, {**({"set": keep} if keep else {}), **({"unset": drop} if drop else {})})
    return undo


_PATS = {
    "reserve_batches": r'platinum_create_gate_batches_total\{gate="reserve"\} (\d+)',
    "reserve_batched": r'platinum_create_gate_batched_total\{gate="reserve"\} (\d+)',
    "reserve_failures": r'platinum_create_gate_batch_failures_total\{gate="reserve"\} (\d+)',
    "setwise_batches": r'platinum_create_reserve_setwise_batches_total\{instance="([^"]+)"\} (\d+)',
    "setwise_batched": r'platinum_create_reserve_setwise_batched_total\{instance="[^"]+"\} (\d+)',
}


def _read(ctx, admin):
    """(instance, {counter: value}) of one /metrics answer, or None when it lacks any of them."""
    code, b, _ = ctx.req("GET", "/metrics", timeout=30, retry_503=False, raw=True, headers=_as(admin))
    text = b.decode("utf-8", "replace") if isinstance(b, (bytes, bytearray)) and code == 200 else ""
    found = {k: re.search(p, text) for k, p in _PATS.items()}
    if not all(found.values()):
        return None
    out = {k: int(m.group(1)) for k, m in found.items() if k != "setwise_batches"}
    out["setwise_batches"] = int(found["setwise_batches"].group(2))
    return found["setwise_batches"].group(1), out


def _snapshot(ctx, admin, first):
    """{instance: counters} over READS reads: the first read of each process (before) or the last (after)."""
    seen = {}
    for _ in range(READS):
        r = _read(ctx, admin)
        if r and (not first or r[0] not in seen):
            seen[r[0]] = r[1]
    return seen


def _judge(ctx, before, after):
    """Fails on a process whose reservation batches failed, or that batched the burst's reservations and none set-wise."""
    batches = batched = 0
    for inst in sorted(set(before) & set(after)):
        d = {k: after[inst][k] - before[inst][k] for k in after[inst]}
        ctx.metric(f"cp_{inst}", d)
        if d["reserve_failures"] > 0:
            raise Fail(f"process {inst}: {d['reserve_failures']} reservation batch(es) failed during the burst "
                       "(platinum_create_gate_batch_failures_total{gate=\"reserve\"})")
        if d["reserve_batched"] > d["reserve_batches"] and d["setwise_batches"] == 0:
            # Some batch of this process carried two or more of the burst's reservations, and none went set-wise.
            raise Fail(f"process {inst} sent {d['reserve_batches']} reservation batches carrying {d['reserve_batched']} "
                       "reservations during the burst and none went set-wise")
        batches += d["setwise_batches"]
        batched += d["setwise_batched"]
    ctx.metric("setwise_batches", batches)
    ctx.metric("setwise_batched", batched)
    if not batches:
        ctx.note("no process was read both before and after with a set-wise batch of this burst (each answer comes "
                 "from one process behind the shared port, or each host's reservations arrived with fewer than 2 in "
                 "flight): the burst was placed whole, the set-wise path was not observed")


def _burst(ctx, n, admin=None, judge=False):
    """n creates at once in the smallest shape: each placed and created once, each running, one exec in each."""
    before = _snapshot(ctx, admin, first=True) if admin else {}
    body = ctx.create_body(shape=(1, 512, ctx.t.shape[2]), wait=True)

    def one(_):
        c, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if isinstance(b, dict) and b.get("id"):
            ctx.adopt(b["id"])
        return c, (b if isinstance(b, dict) else {}), ms

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    bad = [(c, str(b)[:160]) for c, b, _ in made if c not in (200, 201, 202) or not b.get("id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} creates sent at once were not placed and created: {bad[:2]}")
    ids = [b["id"] for _, b, _ in made]
    if len(set(ids)) != n:
        raise Fail(f"{n} creates answered {len(set(ids))} distinct ids")
    for _, b, _ in made:
        if b.get("state") != "running":
            ctx.wait_state(b["id"], {"running"}, timeout=180)

    def run(sid):
        out, _, _ = ctx.exec(sid, ["sh", "-c", "echo ok"], timeout_ms=30000)
        return sid, out

    with ThreadPoolExecutor(max_workers=n) as pool:
        ran = list(pool.map(run, ids))
    wrong = [(sid, out[:80]) for sid, out in ran if "ok" not in out]
    if wrong:
        raise Fail(f"{len(wrong)} of {n} execs did not answer: {wrong[:2]}")
    if admin and judge:
        _judge(ctx, before, _snapshot(ctx, admin, first=False))
    ms = sorted(m for _, _, m in made)
    ctx.metric("burst_creates", n)
    ctx.metric("create_ms_p50", round(ms[len(ms) // 2]))
    ctx.metric("create_ms_max", round(ms[-1]))
    return f"{n} creates at once each placed once, all ran and each answered one exec; create p50 {ms[len(ms) // 2]:.0f} ms, max {ms[-1]:.0f} ms"


def _as_is(ctx, why):
    ctx.metric("mode", "as-is")
    ctx.metric("as_is_reason", why)
    ctx.reserve(BURST)
    try:
        return f"as-is ({why}): " + _burst(ctx, BURST)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)


@check("create.reserve_setwise_burst", "lifecycle", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def create_reserve_setwise_burst(ctx):
    """With createGateBatch, createReserveSetwise and the burst spread on for the check's org (and reservation pick-once
    and reserve-before-spawn on), 18 creates sent at once are each placed on a host once, all run and each answers one
    exec; no reservation batch fails and a process that batched them did so set-wise; every setting goes back."""
    admin = _admin(ctx)
    if not admin:
        return _as_is(ctx, "no operator key (meta.admin_key_file): the settings cannot be read or set")
    rows = _rows(ctx, admin)
    if FEATURE_KEY not in rows:
        return _as_is(ctx, f"{FEATURE_KEY} is not a config key on this API (a release before it)")
    if _is_prod(ctx):
        return _as_is(ctx, "production: the check never changes a setting there")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: no orgId to scope the override to")
    ctx.reserve(BURST)
    undos = []
    try:
        old = _patch_org(ctx, admin, org, {"set": {f: True for f in ORG_FIELDS}}).get("old")
        undos.append(_undo_org(ctx, admin, org, old))
        ctx.metric("org_override", {f: True for f in ORG_FIELDS})
        for key in GLOBAL_KEYS:
            row = rows.get(key)
            if row is None:
                raise Fail(f"{key} is not a config key on this API")
            if row.get("value") is True:
                ctx.metric(key, "true (already)")
                continue
            undos.append(_undo_global(ctx, admin, key, row))
            c, b, _ = ctx.req("PUT", f"/internal/admin/config/{key}", {"value": True}, timeout=30, retry_503=False,
                              headers=_as(admin))
            if c != 200:
                raise Fail(f"PUT /internal/admin/config/{key} true -> {c}: {str(b)[:160]}")
            ctx.metric(key, True)
        request_pause(ctx, SETTLE_S)
        return _burst(ctx, BURST, admin, judge=True)
    finally:
        failing = sys.exc_info()[1] is not None
        try:
            errors = []
            for undo in reversed(undos):
                try:
                    undo()
                except Exception as e:  # every setting goes back, whatever one restore answered
                    errors.append(e)
            if errors and not failing:
                raise errors[0]
            for e in errors:  # the burst's own failure is the one reported; a failed restore is still said
                ctx.note(f"restoring a setting also failed: {e}")
        finally:
            with ctx.cleanup_phase():
                for sid in list(ctx.sandboxes):
                    ctx.delete(sid)
