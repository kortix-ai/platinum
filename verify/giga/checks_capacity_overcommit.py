"""Per-org RAM overcommit (org setting ramOvercommit, apps/api/src/config.ts orgRamOvercommit; scheduler.ts
ramOvercommitOf). Unset for every org: a create has room on a host while ram_allocated_mb + ram_mb <=
ram_total_mb x the host's RAM ratio. With ramOvercommit F (1-2) on its org, that line is scaled by F for the
org's creates only; the sandbox is still booked at its full ram_mb.

The check drives the one thing a user sees: a create one step past the roomiest host's sellable room is
refused 503 code=capacity while the setting is unset, and placed and running once the org has
ramOvercommit 2. GET /v1/capacity (ramMb.maxOneHost) is the scheduler's own room predicate, so the step
past it is read, not guessed. A host with more room than the largest sandbox (64 GiB) is first brought
under it with ballast sandboxes of the org's own, each placed and running under the unchanged line.

It runs serially (alone after the parallel pass): ballast fills the general pool's sellable RAM for a few
minutes. It needs the operator key (meta.admin_key_file): for the run it sets the org's maxRamMb to the
schema's 65,536 and maxTotalRamMb to 16 TiB so the shapes pass the plan limits, and toggles ramOvercommit,
each time waiting 45 s for the control plane's config refresh. Every sandbox is deleted and every field the
check touched is put back to its old value (or unset), pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45          # app_config refreshes every 20 s on every control-plane node
STEP_MB = 1024         # the ask is this much past the roomiest host's room
MAX_ONE_MB = 65536     # the create schema's ram_mb maximum
MAX_BALLAST = 24       # 24 x 64 GiB: a general pool of up to ~1.5 TiB of free sellable RAM
FACTOR = 2
FIELDS = ("ramOvercommit", "maxRamMb", "maxTotalRamMb")
RUN_LIMITS = {"maxRamMb": MAX_ONE_MB, "maxTotalRamMb": 16 * 1024 * 1024}


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip()


class _Org:
    """The run org's override entry: PATCHed with the operator key, put back by restore()."""

    def __init__(self, ctx, admin):
        self.ctx, self.admin, self.old = ctx, admin, None
        code, me, _ = ctx.req("GET", "/v1/me")
        self.id = me.get("orgId") if code == 200 and isinstance(me, dict) else None
        if not self.id:
            raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(self, body):
        c, b, _ = self.ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(self.id)}", body, timeout=30,
                               retry_503=False, headers={"Authorization": f"Bearer {self.admin}"})
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{self.id} {body} -> {c}: {str(b)[:200]}")
        if self.old is None:
            self.old = dict(b.get("old") or {})
        return b

    def restore(self):
        if self.old is None:
            return
        set_ = {f: self.old[f] for f in FIELDS if f in self.old}
        unset = [f for f in FIELDS if f not in self.old]
        self.patch({k: v for k, v in (("set", set_), ("unset", unset)) if v})


def _max_one_host(ctx):
    code, cp, _ = ctx.req("GET", "/v1/capacity", timeout=30)
    try:
        return int(cp["ramMb"]["maxOneHost"])
    except (KeyError, TypeError, ValueError):
        raise Fail(f"GET /v1/capacity -> {code}: no ramMb.maxOneHost: {str(cp)[:200]}")


def _create(ctx, ram_mb, wait):
    cpu, _, disk = ctx.t.shape
    body = ctx.create_body(shape=(cpu, ram_mb, disk), wait=wait)
    body["ram_mb"] = ram_mb   # past the target's min_shape, which create_body may raise it to
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
    if isinstance(b, dict) and b.get("id"):
        ctx.adopt(b["id"])
    return code, b if isinstance(b, dict) else {}


def _running(ctx, b):
    if b.get("state") != "running":
        ctx.wait_state(b["id"], {"running"}, timeout=240)


@check("capacity.org_ram_overcommit", "capacity", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def org_ram_overcommit(ctx):
    """A create one step past the roomiest host's sellable RAM is refused 503 code=capacity while the org has
    no ramOvercommit, and placed, booked at its full ram_mb and running once it has ramOvercommit 2."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and unset by default")
    ctx.reserve(MAX_BALLAST + 4)
    org = _Org(ctx, admin)
    try:
        org.patch({"set": RUN_LIMITS, "unset": ["ramOvercommit"]})
        request_pause(ctx, SETTLE_S)

        # 1. Ballast, under the unchanged line, until the roomiest host's room is under the largest sandbox.
        ballast = 0
        room = _max_one_host(ctx)
        ctx.metric("max_one_host_mb_start", room)
        while room + STEP_MB > MAX_ONE_MB:
            if ballast >= MAX_BALLAST:
                raise Fail(f"{ballast} ballast sandboxes of up to {MAX_ONE_MB} MB left {room} MB of room on the "
                           f"roomiest host; the check cannot step past it")
            size = min(MAX_ONE_MB, room)
            code, b = _create(ctx, size, wait=True)
            if code not in (200, 201, 202) or not b.get("id"):
                raise Fail(f"ballast {ballast + 1} ({size} MB, under the roomiest host's {room} MB) -> {code}: {str(b)[:200]}")
            _running(ctx, b)
            ballast += 1
            room = _max_one_host(ctx)
        ctx.metric("ballast_sandboxes", ballast)

        # 2. Unset: one step past the roomiest host is refused for RAM. Capacity another check is still
        #    giving back can grow under the read; a create that fits is deleted and the read taken again.
        _, min_ram, _ = ctx.t.meta.get("min_shape") or ctx.t.shape
        for attempt in range(3):
            ask = max(room + STEP_MB, int(min_ram))
            code, b = _create(ctx, ask, wait=False)
            if code == 503 and b.get("code") == "capacity":
                break
            if code in (200, 201, 202) and b.get("id"):
                ctx.note(f"unset: {ask} MB was placed (room grew after the read, attempt {attempt + 1}); deleted, read again")
                ctx.delete(b["id"])
                request_pause(ctx, 10)
                room = _max_one_host(ctx)
                continue
            raise Fail(f"unset: a {ask} MB create past the roomiest host's {room} MB -> {code}: {str(b)[:200]}")
        else:
            raise Fail(f"unset: a create one step past the roomiest host was placed 3 times; the read never held")
        if b.get("resource") not in (None, "ram"):
            raise Fail(f"unset: the {ask} MB refusal names resource {b.get('resource')!r}, not ram: {str(b)[:200]}")
        ctx.metric("ask_mb", ask)
        ctx.metric("unset_answer", code)

        # 3. ramOvercommit 2: the same create is placed, booked whole, and runs.
        org.patch({"set": {"ramOvercommit": FACTOR}})
        request_pause(ctx, SETTLE_S)
        code, b = _create(ctx, ask, wait=False)
        if code not in (200, 201, 202) or not b.get("id"):
            raise Fail(f"ramOvercommit {FACTOR}: the {ask} MB create refused while unset -> {code}: {str(b)[:200]}")
        _running(ctx, b)
        c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
        booked = (got or {}).get("ram_mb", (got or {}).get("ramMb")) if isinstance(got, dict) else None
        if booked is not None and int(booked) != ask:
            raise Fail(f"ramOvercommit {FACTOR}: the sandbox reads ram_mb {booked}, asked {ask}")
        ctx.metric("overcommit_answer", code)
        ctx.metric("overcommit_sandbox_ram_mb", booked)
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
            org.restore()
