"""Templates: the catalogue lists ready templates, every ready template boots, a from-image
build becomes a bootable template (verify/feature-matrix-e2e.sh FULL; e2e-30 4-5)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, Skip, check, clock


def _templates(ctx):
    code, b, _ = ctx.req("GET", "/v1/templates")
    if code != 200:
        raise Fail(f"GET /v1/templates -> {code}")
    return b if isinstance(b, list) else (b or {}).get("templates") or []


@check("template.catalogue_lists_target_template", "template", needs=("fleet",))
def catalogue(ctx):
    """GET /v1/templates lists the target's template as ready. `pt-base` is also the default
    ALIAS (apps/api/src/defaultTemplate.ts): where no row has that name (prod), a create
    naming it builds the default image, so the catalogue need not list it."""
    rows = _templates(ctx)
    mine = [t for t in rows if t.get("name") == ctx.t.template or t.get("id") == ctx.t.template]
    if not mine and ctx.t.template == "pt-base":
        ctx.note(f"pt-base is the default alias here, not a catalogue row ({len(rows)} rows listed)")
        if not any(t.get("state") == "ready" for t in rows):
            raise Fail(f"the catalogue lists no ready template ({len(rows)} rows)")
        return
    if not mine:
        raise Fail(f"template {ctx.t.template} not in the catalogue ({len(rows)} rows)")
    if mine[0].get("state") not in (None, "ready"):
        raise Fail(f"template {ctx.t.template} state {mine[0].get('state')!r}")


# Templates other checks create and then patch or delete while this one runs (template.patch*,
# from_image_build_boots): booting one races its owner ("sandbox not running"), so they are skipped.
# Live browser images (live-browser-*, browsers/liveTemplate.ts) are skipped too: a sandbox create from
# one is refused by design (403 template_reserved, checks_browsers_live_image.py tests that), and each
# re-bake deletes the previous one, so one listed here can be gone by its create (404 template_not_found,
# preprod gate fa7ca6741 2026-12-21). The catalogue lists newest first, so they took boot slots too.
_OTHER_CHECKS_TEMPLATES = ("giga-patch-", "giga-img-", "giga-drv-", "live-browser-")


def boot_candidates(rows):
    """The ready, named templates this check boots (up to 6), without other checks' throwaway ones."""
    return [t for t in rows if t.get("state") in (None, "ready") and t.get("name")
            and not t["name"].startswith(_OTHER_CHECKS_TEMPLATES)][:6]


@check("template.every_ready_template_boots", "template", cost="heavy", needs=("fleet",))
def every_ready(ctx):
    """Each ready template in the catalogue (up to 6) creates a sandbox that runs a command."""
    rows = boot_candidates(_templates(ctx))
    if not rows:
        raise Skip("no ready templates")
    bad = []
    for t in rows:
        t0 = clock()
        # a template's defaults are its minimum shape (create answers 400 below_template_minimum)
        cpu, ram, disk = ctx.t.shape
        shape = (max(cpu, t.get("defaultCpu") or 0), max(ram, t.get("defaultRamMb") or 0), max(disk, t.get("defaultDiskGb") or 0))
        try:
            sid, _ = ctx.create(template=t["name"], shape=shape)
            out = ctx.exec(sid, "echo boot-ok")[0].strip()
            ctx.time(f"create_to_exec[{t['name'][:24]}]", (clock() - t0) * 1000)
            if out != "boot-ok":
                bad.append(f"{t['name']}: exec {out!r}")
            ctx.delete(sid)
        except Fail as e:
            # A template only Platinum Browsers may create from (a live browser image, browsers/
            # liveImage.ts): the sandbox create's 403 template_reserved is the design, not a boot failure.
            if "template_reserved" in str(e):
                ctx.note(f"{t['name']} is reserved for Platinum Browsers (403 template_reserved): skipped")
                continue
            bad.append(f"{t['name']}: {e}")
    if bad:
        raise Fail("; ".join(bad)[:600])


@check("template.from_image_build_boots", "template", cost="heavy", needs=("fleet",))
def from_image(ctx):
    """POST /v1/templates/from-image (debian:12-slim) reaches ready and boots (feature-matrix FULL)."""
    name = f"giga-img-{int(time.time())}"
    code, b, _ = ctx.req("POST", "/v1/templates/from-image", {"name": name, "image": "debian:12-slim", "size_mb": 1024}, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code in (403, 404):
        raise Skip(f"from-image builds unavailable on {ctx.t.name} ({code})")
    if code not in (200, 201, 202) or not tid:
        raise Fail(f"from-image -> {code}: {str(b)[:160]}")
    try:
        t0 = clock()
        st = g.until(lambda: (lambda r: r if r in ("ready", "failed") else None)(
            next((t.get("state") for t in _templates(ctx) if t.get("id") == tid), None)), 900, 10, f"template {name} build")
        ctx.time("from_image_build", (clock() - t0) * 1000)
        if st != "ready":
            raise Fail(f"from-image build ended {st}")
        sid, _ = ctx.create(template=name)
        if not ctx.exec(sid, "cat /etc/debian_version")[0].strip():
            raise Fail("the from-image sandbox has no /etc/debian_version")
    finally:
        with ctx.cleanup_phase():
            for sid in ctx.sandboxes:  # a live sandbox pins its template: DELETE would 409 and leak it
                ctx.delete(sid)
            ctx.req("DELETE", f"/v1/templates/{tid}", timeout=60)
