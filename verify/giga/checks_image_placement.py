"""Image creates follow placement (flags.image_creates_follow_placement; apps/api/src/imageCreateRegion.ts).

A sandbox create from an image (`image: {base_image}`) that names no region was made in the region of the control plane
that served the call, while the org's other region-less creates land in the region of its default template (GET /v1/me
create_region). An org whose default template lives in us-east therefore made its image sandboxes in eu-west through
api.platinum.dev, and a US client's every create and exec on them crossed the Atlantic (Prod 2026-12-15). With the flag
on for the org, such a create is made in the org's create region.

The check, on its own org, through the default API host only:
1. Two regions: GET /v1/regions names a region another API host serves. One region (the lane, Dev): off production and
   with the operator key, turn imageCreatesFollowPlacement on for this run's org (put back after: the undo is made
   before the PATCH and retried), prove GET /v1/me names no other image_create_region and a region-less image create
   is still made in the only region and answers its first exec; the cross-region move cannot be observed with one
   region. Production or no key: Skip. (2026-12-15: the gate counts a skipped feature check as not proven, and every
   release with #4600 failed Features on this check.)
2. The flag on for the org, read with the operator key (meta.admin_key_file) from the effective configuration:
   limits.org_overrides[org].imageCreatesFollowPlacement (true/false wins), else flags.image_creates_follow_placement.
   Without the key, or off: Skip (off by default: nothing to observe), after checking that GET /v1/me names no
   image_create_region (the TypeScript SDK sends image creates to that region only while it is named). No
   defaultTemplate of the org's own: Skip.
3. GET /v1/me create_region: where the org's region-less creates land (its default template's region). Absent, or
   the default host's own region (nothing would move): Skip. Its image_create_region must name the same region.
4. POST /v1/sandboxes {image: ubuntu:24.04} naming no region and no template -> the sandbox is in create_region, and a
   first exec through the default host reads Ubuntu 24.04 from /etc/os-release. The sandbox is deleted by the run.
"""
from __future__ import annotations

import os
import time

import gutil as g
from core import Fail, Skip, check, request_pause

IMAGE = "ubuntu:24.04"
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
PENDING_TRIES = 4  # a first create in a region may wait for its inline build (503 image_build_pending, retryable)


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    p = os.path.expanduser(p) if p else None
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip()


def _regions(ctx):
    """(the default host's own region, {region: api_url}) from GET /v1/regions; the serving control plane lists its own first."""
    code, rows, _ = ctx.req("GET", "/v1/regions")
    rows = [r for r in rows if isinstance(r, dict) and isinstance(r.get("region"), str)] if code == 200 and isinstance(rows, list) else []
    if not rows:
        raise Fail(f"GET /v1/regions -> {code}: lists no region: {str(rows)[:200]}")
    return rows[0]["region"], {r["region"]: (r.get("api_url") or "").rstrip("/") for r in rows}


def _me(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    if code != 200 or not isinstance(me, dict) or not me.get("orgId"):
        raise Fail(f"GET /v1/me -> {code}: named no orgId")
    return me["orgId"], me.get("create_region"), me.get("image_create_region")


def _follows(ctx, admin, org):
    """(is flags.image_creates_follow_placement on for `org`, its own override winning; its own defaultTemplate or None)."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    over = value.get("limits.org_overrides")
    mine = ((over or {}).get(org) or {}) if isinstance(over, dict) else {}
    own = mine.get("imageCreatesFollowPlacement")
    tpl = mine.get("defaultTemplate")
    on = own if isinstance(own, bool) else value.get("flags.image_creates_follow_placement") is True
    return on, tpl if isinstance(tpl, str) and tpl else None


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _patch_org(ctx, admin, org, body):
    c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30, retry_503=False,
                      headers={"Authorization": f"Bearer {admin}"})
    if c != 200 or not isinstance(b, dict) or not b.get("ok"):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")


def _own_setting(ctx, admin, org):
    """This org's own imageCreatesFollowPlacement as stored (True/False), or None when unset."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    over = value.get("limits.org_overrides")
    own = ((over or {}).get(org) or {}).get("imageCreatesFollowPlacement") if isinstance(over, dict) else None
    return own if isinstance(own, bool) else None


def _undo_with_retry(undo, tries=3):
    """Run `undo` up to `tries` times (a lost answer or a 503 must not leave the org's setting on)."""
    last = None
    for i in range(tries):
        try:
            undo()
            return None
        except Exception as e:  # noqa: BLE001 - every failure of the undo is retried
            last = e
            time.sleep(2 * (i + 1))
    return last


def _create_and_exec(ctx, expected, own):
    """POST an image create naming no region; it must land in `expected` and answer a first exec (Ubuntu 24.04)."""
    ctx.reserve()
    body = {"image": {"base_image": IMAGE}, "metadata": {"giga_run": ctx.run_id}, "wait": True}
    for attempt in range(PENDING_TRIES):
        code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
        if code == 503 and isinstance(b, dict) and b.get("code") == "image_build_pending" and attempt < PENDING_TRIES - 1:
            time.sleep(float(b.get("retry_after") or 15))
            continue
        break
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"POST /v1/sandboxes from image {IMAGE} naming no region -> {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    if b.get("region") != expected:
        raise Fail(f"an image create naming no region landed in {b.get('region')!r}, not {expected!r} where the org's "
                   f"region-less creates land (GET /v1/me create_region; default host {own})")
    ctx.metric("image_create_region", expected)
    if code == 202 or b.get("wait_timed_out"):
        ctx.wait_state(b["id"], {"running"}, timeout=180)
    out, _, ms = ctx.exec(b["id"], "cat /etc/os-release")
    if "Ubuntu" not in out or "24.04" not in out:
        raise Fail(f"first exec in the image sandbox read {out[:120]!r}, not Ubuntu 24.04")
    ctx.metric("image_create_first_exec_ms", round(ms, 1))
    return ms


def _single_region(ctx, home, regions, own):
    """Single-region API: off production, with the operator key, turn imageCreatesFollowPlacement on for this run's
    org and prove a region-less image create is still made in the only region and answers its first exec."""
    if _is_prod(ctx):
        raise Skip(f"single-region production API ({sorted(regions)}): the check never changes an org's setting there")
    admin = _admin(ctx)
    if not admin:
        raise Skip(f"single-region API ({sorted(regions)}) and no operator key (meta.admin_key_file) to turn "
                   "imageCreatesFollowPlacement on for this org: nothing to observe")
    org = _me(ctx)[0]
    old = _own_setting(ctx, admin, org)
    ctx.metric("org_image_creates_follow_placement_old", old if isinstance(old, bool) else "unset")
    # The undo exists before the PATCH: a PATCH that commits but whose answer is lost is still put back.
    undo = (lambda: _patch_org(ctx, admin, org, {"set": {"imageCreatesFollowPlacement": old}})) if isinstance(old, bool) \
        else (lambda: _patch_org(ctx, admin, org, {"unset": ["imageCreatesFollowPlacement"]}))
    failed = None
    try:
        _patch_org(ctx, admin, org, {"set": {"imageCreatesFollowPlacement": True}})
        request_pause(ctx, SETTLE_S)
        on, _ = _follows(ctx, admin, org)
        if not on:
            raise Fail(f"imageCreatesFollowPlacement=true was set for org {org}, and the effective configuration reads it off")
        image_region = _me(ctx)[2]
        if image_region not in (None, home):
            raise Fail(f"single-region API ({home}) and GET /v1/me names image_create_region {image_region!r}: the "
                       "TypeScript SDK would send image creates to a region this API does not have")
        ms = _create_and_exec(ctx, home, own)
        ctx.metric("image_creates_follow_placement", "on (single-region: stays in the only region)")
        ctx.note(f"single-region: with the flag on, an image create naming no region stayed in {home}; first exec {ms:.0f} ms")
    except BaseException as e:
        failed = e
        raise
    finally:
        err = _undo_with_retry(undo)
        if err is not None:
            if failed is None:
                raise Fail(f"could not put back imageCreatesFollowPlacement={old!r} for org {org}: {err}")
            ctx.note(f"also could not put back imageCreatesFollowPlacement={old!r} for org {org}: {err}")


@check("sandbox.placement.image_create_follows_org", "sandbox", kind="correctness", cost="heavy")
def image_create_follows_org(ctx):
    """With image creates following placement, a region-less create from an image is made in the org's create region
    (GET /v1/me create_region), not in the region of the API host that served it, and its first exec answers."""
    home, regions = _regions(ctx)
    own = ctx.t.api.rstrip("/")
    if not any(url and url != own for url in regions.values()):
        return _single_region(ctx, home, regions, own)
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file) to read whether flags.image_creates_follow_placement is on for this org")
    org, expected, image_region = _me(ctx)
    on, template = _follows(ctx, admin, org)
    if not on:
        if image_region is not None:
            raise Fail(f"GET /v1/me names image_create_region {image_region!r} while image creates do not follow placement "
                       "for this org: the TypeScript SDK would send them there, away from where the API puts them")
        raise Skip("flags.image_creates_follow_placement is off for this org (default): image creates stay on the serving region")
    if not template:
        raise Skip("the org has no defaultTemplate of its own: image creates follow only that (the environment default is not followed)")
    if expected not in regions:
        raise Skip(f"GET /v1/me names no listed create_region ({expected!r}): where the org's creates land is not observable")
    if expected == home:
        raise Skip(f"the org's create region {expected!r} is the default host's own: an image create would not move")
    if image_region is None:
        # Left out when the API's 500 ms read budget ran out: read it once more before calling it missing.
        time.sleep(1)
        image_region = _me(ctx)[2]
    if image_region != expected:
        raise Fail(f"GET /v1/me image_create_region is {image_region!r}, not {expected!r} where the API puts the org's "
                   "image creates: the TypeScript SDK sends its region-less image creates where that field says")
    ms = _create_and_exec(ctx, expected, own)
    ctx.note(f"image create naming no region made in {expected} (default host {own}); first exec {ms:.0f} ms")
