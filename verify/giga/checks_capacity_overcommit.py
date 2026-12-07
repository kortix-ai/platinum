"""Per-org RAM overcommit (org setting ramOvercommit, apps/api/src/config.ts orgRamOvercommit; scheduler.ts
ramOvercommitOf). Unset for every org: a create has room on a host while ram_allocated_mb + ram_mb <=
ram_total_mb x the host's RAM ratio. With ramOvercommit F (1-2) on its org, that line is scaled by F for the
org's creates only; the sandbox is still booked at its full ram_mb.

The check drives the one thing a user sees: a create one step past the roomiest host's sellable room is
refused 503 code=capacity while the setting is unset, and placed and running once the org has
ramOvercommit 2. GET /v1/capacity (ramMb.maxOneHost) is the scheduler's own room predicate, so the step
past it is read, not guessed, and read again right before each create. A host with more room than the
largest plain sandbox (32 GiB) is first brought under it with ballast sandboxes of the org's own, each placed and
running under the unchanged line.

Ballast is only ever made with the setting unset: with the factor, a ballast box could itself land past a
host's line. Room other checks give back while the setting settles can grow past the largest plain create;
the setting is then unset, the room ballasted again and the setting set again, up to REBALLAST_ROUNDS times.

It runs serially (alone after the parallel pass): ballast fills the general pool's sellable RAM for a few
minutes. It needs the operator key (meta.admin_key_file). For the run it sets the org's maxRamMb to the
plain-create cap of 32,768 and maxTotalRamMb to 16 TiB, and limits.org_max_fleet_share_pct to 100 (one org may
otherwise hold about one host of a two-host region, less than the ballast), and toggles ramOvercommit,
each time waiting 45 s for the control plane's config refresh and its 30 s region-supply cache. Every
sandbox is deleted and every value it touched is put back as it was read before the run (or unset),
pass or fail; it then waits, bounded, for the ballast's room to come back.
"""
from __future__ import annotations

import os
import time

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45          # app_config refreshes every 20 s, the region supply every 30 s
STEP_MB = 1024         # the ask is this much past the roomiest host's room
# The largest ram_mb a plain create may ask for (api/sandboxes.ts overRamSchemaMax: 32,768 MB unless the root
# disk is a volume). The schema's 65,536 is refused 400 spec_over_tier_cap: release gate e314e579b
# (2026-12-06) failed this check on "ballast 1 (65536 MB ...) -> 400 ... (32768 MB".
MAX_ONE_MB = 32768
MAX_BALLAST = 48       # 48 x 32 GiB: a general pool of up to ~1.5 TiB of free sellable RAM
FACTOR = 2
FIELDS = ("ramOvercommit", "maxRamMb", "maxTotalRamMb")
RUN_LIMITS = {"maxRamMb": MAX_ONE_MB, "maxTotalRamMb": 16 * 1024 * 1024}
SHARE_KEY = "limits.org_max_fleet_share_pct"
RELEASE_WAIT_S = 120
# Room other checks give back while ramOvercommit settles can grow past the largest plain create: release gate
# b755233ee (2026-12-07 04:24) failed on "the roomiest host's room grew to 35172 MB while the setting settled".
# Each round unsets the setting, ballasts the room back under the line and sets it again (2 settles + ballast).
REBALLAST_ROUNDS = 3


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip()


class _Lane:
    """The run org's override entry and the fleet-share key, read before any change and put back by restore()."""

    def __init__(self, ctx, admin):
        self.ctx, self.headers = ctx, {"Authorization": f"Bearer {admin}"}
        code, me, _ = ctx.req("GET", "/v1/me")
        self.org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
        if not self.org:
            raise Fail(f"GET /v1/me -> {code}: named no orgId")
        code, b, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False, headers=self.headers)
        rows = {r.get("key"): r for r in (b.get("config") or []) if isinstance(r, dict)} if code == 200 and isinstance(b, dict) else None
        if not rows or "limits.org_overrides" not in rows or SHARE_KEY not in rows:
            raise Fail(f"GET /internal/admin/config.json -> {code}: no limits.org_overrides or {SHARE_KEY}: {str(b)[:160]}")
        entry = (rows["limits.org_overrides"].get("value") or {}).get(self.org) or {}
        self.old_entry = {f: entry[f] for f in FIELDS if f in entry}
        share = rows[SHARE_KEY]
        self.old_share = share.get("value") if share.get("source") == "db" else None
        self.touched_entry = self.touched_share = False

    def patch(self, body):
        self.touched_entry = True
        c, b, _ = self.ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(self.org)}", body, timeout=30,
                               retry_503=False, headers=self.headers)
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{self.org} {body} -> {c}: {str(b)[:200]}")

    def share(self, value):
        self.touched_share = True
        c, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{SHARE_KEY}", {"value": value}, timeout=30,
                               retry_503=False, headers=self.headers)
        if c != 200:
            raise Fail(f"PUT /internal/admin/config/{SHARE_KEY} {value} -> {c}: {str(b)[:200]}")

    def restore(self):
        """Every value back as read; returns the problems instead of raising, so a failure it follows stays visible."""
        problems = []
        if self.touched_entry:
            set_ = dict(self.old_entry)
            unset = [f for f in FIELDS if f not in self.old_entry]
            try:
                self.patch({k: v for k, v in (("set", set_), ("unset", unset)) if v})
            except Fail as e:
                problems.append(str(e))
        if self.touched_share:
            if self.old_share is None:
                c, b, _ = self.ctx.req("DELETE", f"/internal/admin/config/{SHARE_KEY}", timeout=30, retry_503=False,
                                       headers=self.headers)
            else:
                c, b, _ = self.ctx.req("PUT", f"/internal/admin/config/{SHARE_KEY}", {"value": self.old_share}, timeout=30,
                                       retry_503=False, headers=self.headers)
            if c != 200:
                problems.append(f"restoring {SHARE_KEY} -> {c}: {str(b)[:160]}")
        return problems


def _max_one_host(ctx):
    code, cp, _ = ctx.req("GET", "/v1/capacity", timeout=30)
    try:
        return int(cp["ramMb"]["maxOneHost"])
    except (KeyError, TypeError, ValueError):
        raise Fail(f"GET /v1/capacity -> {code}: no ramMb.maxOneHost: {str(cp)[:200]}")


def _create(ctx, ram_mb, wait, retry_503=False):
    cpu, _, disk = ctx.t.shape
    body = ctx.create_body(shape=(cpu, ram_mb, disk), wait=wait)
    body["ram_mb"] = ram_mb   # past the target's min_shape, which create_body may raise it to
    code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=retry_503)
    if isinstance(b, dict) and b.get("id"):
        ctx.adopt(b["id"])
    return code, b if isinstance(b, dict) else {}


def _running(ctx, b):
    if b.get("state") != "running":
        ctx.wait_state(b["id"], {"running"}, timeout=240)


def _ballast(ctx, made):
    """Ballast until the roomiest host's room plus a step fits one create; returns that room."""
    room = _max_one_host(ctx)
    while room + STEP_MB > MAX_ONE_MB:
        if made[0] >= MAX_BALLAST:
            raise Fail(f"{made[0]} ballast sandboxes of up to {MAX_ONE_MB} MB left {room} MB of room on the "
                       f"roomiest host; the check cannot step past it")
        size = min(MAX_ONE_MB, room)
        # A capacity 503 here is a real failure (it fits by the read); a transient 503 (a busy control
        # plane, the shedding brake) is retried by ctx.req.
        code, b = _create(ctx, size, wait=True, retry_503=True)
        if code not in (200, 201, 202) or not b.get("id"):
            raise Fail(f"ballast {made[0] + 1} ({size} MB, under the roomiest host's {room} MB) -> {code}: {str(b)[:200]}")
        _running(ctx, b)
        made[0] += 1
        room = _max_one_host(ctx)
    return room


@check("capacity.org_ram_overcommit", "capacity", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def org_ram_overcommit(ctx):
    """A create one step past the roomiest host's sellable RAM is refused 503 code=capacity while the org has
    no ramOvercommit, and placed and running once it has ramOvercommit 2."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and unset by default")
    ctx.reserve(MAX_BALLAST + 4)
    lane = _Lane(ctx, admin)
    failed = False
    start_room = None
    problems = []
    try:
        lane.patch({"set": RUN_LIMITS, "unset": ["ramOvercommit"]})
        lane.share(100)
        request_pause(ctx, SETTLE_S)
        start_room = _max_one_host(ctx)
        ctx.metric("max_one_host_mb_start", start_room)

        # 1-2. Unset: one step past the roomiest host (brought under 32 GiB by ballast) is refused for RAM.
        #      Room another check is still giving back can grow under the read: a create that fits is
        #      deleted, and the ballast and the read are taken again.
        made = [0]
        _, min_ram, _ = ctx.t.meta.get("min_shape") or ctx.t.shape
        for attempt in range(3):
            room = _ballast(ctx, made)
            ask = max(room + STEP_MB, int(min_ram))
            code, b = _create(ctx, ask, wait=False)
            if code == 503 and b.get("code") == "capacity":
                break
            if code in (200, 201, 202) and b.get("id"):
                ctx.note(f"unset: {ask} MB was placed (room grew after the read, attempt {attempt + 1}); deleted, read again")
                ctx.delete(b["id"])
                request_pause(ctx, 10)
                continue
            raise Fail(f"unset: a {ask} MB create past the roomiest host's {room} MB -> {code}: {str(b)[:200]}")
        else:
            raise Fail("unset: a create one step past the roomiest host was placed 3 times; the read never held")
        if b.get("resource") not in (None, "ram"):
            raise Fail(f"unset: the {ask} MB refusal names resource {b.get('resource')!r}, not ram: {str(b)[:200]}")
        ctx.metric("ballast_sandboxes", made[0])
        ctx.metric("ask_mb", ask)
        ctx.metric("unset_answer", code)

        # 3. ramOvercommit 2: a create still past the roomiest host's room (read again now) is placed and runs.
        #    No ballast while the setting is set: with the factor, a ballast box could itself land past a host's
        #    line. Room another check gives back during the settle can grow past the largest plain create; then
        #    the setting is unset (and settled) again, the room ballasted under the line, and the setting set again.
        for rounds in range(REBALLAST_ROUNDS + 1):
            lane.patch({"set": {"ramOvercommit": FACTOR}})
            request_pause(ctx, SETTLE_S)
            room = _max_one_host(ctx)
            if room + STEP_MB <= MAX_ONE_MB:
                break
            if rounds == REBALLAST_ROUNDS:
                raise Fail(f"ramOvercommit {FACTOR}: the roomiest host's room grew to {room} MB while the setting "
                           f"settled, again after {REBALLAST_ROUNDS} rounds of unset, ballast, set; no create can "
                           f"step past it")
            ctx.note(f"ramOvercommit {FACTOR}: the roomiest host's room grew to {room} MB while the setting settled "
                     f"(round {rounds + 1}); unset, ballast again, set again")
            lane.patch({"unset": ["ramOvercommit"]})
            request_pause(ctx, SETTLE_S)
            _ballast(ctx, made)
        ctx.metric("reballast_rounds", rounds)
        ctx.metric("ballast_sandboxes", made[0])
        ask = max(ask, room + STEP_MB)
        code, b = _create(ctx, ask, wait=False)
        if code not in (200, 201, 202) or not b.get("id"):
            raise Fail(f"ramOvercommit {FACTOR}: a {ask} MB create past the roomiest host's {room} MB -> {code}: {str(b)[:200]}")
        _running(ctx, b)
        c, got, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}", timeout=20)
        booked = (got or {}).get("ram_mb", (got or {}).get("ramMb")) if isinstance(got, dict) else None
        if booked is not None and int(booked) != ask:
            raise Fail(f"ramOvercommit {FACTOR}: the sandbox reads ram_mb {booked}, asked {ask}")
        ctx.metric("overcommit_answer", code)
        ctx.metric("overcommit_room_mb", room)
        ctx.metric("overcommit_sandbox_ram_mb", booked)
    except BaseException:
        failed = True
        raise
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                try:
                    ctx.delete(sid)
                except Exception as e:  # noqa: BLE001 - the run's own cleanup deletes it again
                    problems.append(f"delete {sid}: {e}")
            problems += lane.restore()
            # The ballast's room comes back as its hosts report the deletes; later serial checks need it.
            if start_room is not None:
                try:
                    end = time.monotonic() + RELEASE_WAIT_S
                    back = _max_one_host(ctx)
                    while back < start_room - MAX_ONE_MB and time.monotonic() < end:
                        request_pause(ctx, 5)
                        back = _max_one_host(ctx)
                    ctx.metric("max_one_host_mb_end", back)
                except Exception as e:  # noqa: BLE001 - informational
                    ctx.note(f"waiting for the ballast's room: {e}")
        if problems:
            if failed:
                ctx.note(f"restore after the failure: {problems}")
            else:
                raise Fail(f"could not put the run's values back: {problems}")
