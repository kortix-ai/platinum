"""An operator prebuilds an org's inline image template (POST /internal/admin/orgs/:orgId/images/prebuild;
apps/api/src/api/adminImagePrebuild.ts).

A sandbox create from an image resolves it to the org's own inline template in the region that makes the sandbox; the
org's first create of an image there waits for the build (503 image_build_pending, 25.7 s on Dev 2026-12-15). The
operator's prebuild runs the create's own resolve as the org, so that first create is a cache hit.

The check, off production, with the operator key (meta.admin_key_file), for this run's own org (GET /v1/me):
1. POST .../images/prebuild {image: debian:12-slim, wait_s: 60}, again until it answers 200 {state: ready} (at most
   BUILD_BUDGET_S): the org's inline template for the image, in this control plane's region.
2. The same call again: 200, the same template_id, started false (idempotent: no second build).
3. {image: <a floating tag>}: 400 floating_tag_rejected, nothing built.
4. POST /v1/sandboxes {image: {base_image: debian:12-slim}} naming no region: 201 on the FIRST attempt (never 503
   image_build_pending), from that template when the sandbox names its template, and its first exec answers. The
   sandbox is deleted by the run.
Production or no operator key: Skip (the route is operator-only and the build is billed to the org).
"""
from __future__ import annotations

import os
import time

import gutil as g
from core import Fail, Skip, check

IMAGE = "debian:12-slim"
BUILD_BUDGET_S = 600  # an uncached inline build: 66 s p50, 146 s p90 (Dev 2026-12-04)


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    p = os.path.expanduser(p) if p else None
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip()


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _prebuild(ctx, admin, org, body):
    return ctx.req("POST", f"/internal/admin/orgs/{g.q(org)}/images/prebuild", body, timeout=120, retry_503=False,
                   headers={"Authorization": f"Bearer {admin}"})


@check("template.prebuild.org_image_cache_hit", "template", kind="correctness", cost="heavy")
def org_image_cache_hit(ctx):
    """An operator's prebuild leaves the org's inline template ready, idempotently, and the org's first region-less
    image create of that image is served from it at once (201, never image_build_pending)."""
    if _is_prod(ctx):
        raise Skip("production: the check never builds a billed template for an org there")
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the prebuild route is operator-only")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    end = time.monotonic() + BUILD_BUDGET_S
    code, b, _ = _prebuild(ctx, admin, org, {"image": IMAGE, "wait_s": 60})
    while code == 202 and time.monotonic() < end:
        if not isinstance(b, dict) or not str(b.get("template_id", "")).startswith("tpl_") or b.get("state") != "building":
            raise Fail(f"prebuild 202 without a building template: {str(b)[:200]}")
        time.sleep(5)
        code, b, _ = _prebuild(ctx, admin, org, {"image": IMAGE, "wait_s": 60})
    if code != 200 or not isinstance(b, dict) or b.get("state") != "ready" or not str(b.get("template_id", "")).startswith("tpl_"):
        raise Fail(f"prebuild of {IMAGE} for {org} -> {code}: {str(b)[:300]} (wanted 200 ready within {BUILD_BUDGET_S}s)")
    tpl = b["template_id"]
    ctx.metric("prebuild_template", tpl)

    code, again, _ = _prebuild(ctx, admin, org, {"image": IMAGE})
    if code != 200 or not isinstance(again, dict) or again.get("template_id") != tpl or again.get("started") is not False:
        raise Fail(f"a second prebuild -> {code}: {str(again)[:200]} (wanted 200, the same {tpl}, started false)")

    code, f, _ = _prebuild(ctx, admin, org, {"image": "debian:latest"})
    if code != 400 or not isinstance(f, dict) or f.get("code") != "floating_tag_rejected":
        raise Fail(f"prebuild of a floating tag -> {code}: {str(f)[:200]} (wanted 400 floating_tag_rejected)")

    ctx.reserve()
    code, s, ms = ctx.req("POST", "/v1/sandboxes", {"image": {"base_image": IMAGE}, "metadata": {"giga_run": ctx.run_id}, "wait": True},
                          timeout=180, retry_503=False)
    if code not in (200, 201, 202) or not isinstance(s, dict) or not s.get("id"):
        raise Fail(f"the org's first image create after the prebuild -> {code}: {str(s)[:200]} (wanted 201 at once, not an inline build)")
    ctx.adopt(s["id"])
    used = s.get("templateId") or s.get("template_id")
    if used and used != tpl:
        raise Fail(f"the image create used {used}, not the prebuilt {tpl}")
    ctx.metric("create_after_prebuild_ms", round(ms, 1))
    if code == 202 or s.get("wait_timed_out"):
        ctx.wait_state(s["id"], {"running"}, timeout=180)
    out, _, _ = ctx.exec(s["id"], "cat /etc/os-release")
    if "Debian" not in out:
        raise Fail(f"first exec in the image sandbox read {out[:120]!r}, not Debian")
    ctx.note(f"prebuilt {tpl} for {org}; the first image create answered {code} in {ms:.0f} ms")
