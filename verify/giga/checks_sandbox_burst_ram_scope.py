"""Burst RAM scoped to the org's default template (org override `sandboxBurstRamDefaultTemplateOnly`, off for every org;
apps/api config.ts sandboxBurstRamDefaultTemplateOnly, seedBaker.ts burstRamMbForCreate and burstSnapshotConfigs).

With the scope on, an org's burst RAM (sandboxBurstRamMb, checks_sandbox_burst_ram.py) covers only the creates of the
template its defaultTemplate names (a global template or its own). A create of any other of its templates (its inline
image templates among them) keeps the RAM it asked for, and the seed baker takes no capture at the burst RAM of those.

sandbox.burst_ram_default_template, off production and with the target's operator credential only, grants the check's
own org BURST_MB with the scope on in one PATCH (a control plane without the scope refuses the field as not
patchable), then makes one create naming no template and no size. When its template has a stateful capture and the
org's defaultTemplate does not name it (the environment's default for an org naming none), the lone create must keep
its own RAM; an org naming none then has that template named its defaultTemplate. Once its template is the one the
org's defaultTemplate names, the check waits for its capture at BURST_MB on a host, and a lone create must run a guest
of about BURST_MB. A cold boot keeps its RAM either way. The grant, the scope and the default are put back as they
were (the undo is built before the PATCH and retried). Serial, as sandbox.burst_ram: the grant changes every create
of the org while it is on.
"""
import gutil as g
import checks_sandbox_burst_ram as b
from core import Fail, Skip, check, request_pause

SCOPE = "sandboxBurstRamDefaultTemplateOnly"


def _own_entry(ctx, admin, org):
    """The org's own limits.org_overrides entry as stored ({} when it has none)."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    entry = (value.get("limits.org_overrides") or {}).get(org)
    return entry if isinstance(entry, dict) else {}


def _names_default(default_name, tid, name):
    """Does the org's defaultTemplate name this template, as a create naming none looks it up (any case, or its id)?"""
    return default_name is not None and (tid == default_name or (name or "").lower() == default_name.lower())


def _template_name(ctx, tid):
    code, t, _ = ctx.req("GET", f"/v1/templates/{g.q(tid)}", timeout=30)
    return t.get("name") if code == 200 and isinstance(t, dict) else None


def _undo_body(entry):
    """The PATCH that puts the grant, the scope and the default template back as `entry` had them (the check names a
    default template only for an org that has none)."""
    put, drop = {}, ([] if isinstance(entry.get("defaultTemplate"), str) else ["defaultTemplate"])
    old_grant = entry.get(b.FIELD)
    old_scope = entry.get(SCOPE)
    for field, old in ((b.FIELD, old_grant if isinstance(old_grant, int) and not isinstance(old_grant, bool) else None),
                       (SCOPE, old_scope if isinstance(old_scope, bool) else None)):
        if old is None:
            drop.append(field)
        else:
            put[field] = old
    return {**({"set": put} if put else {}), **({"unset": drop} if drop else {})}


@check("sandbox.burst_ram_default_template", "sandbox", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def sandbox_burst_ram_default_template(ctx):
    """With sandboxBurstRamMb granted to its own org and scoped to its default template, a lone create of the template
    the org's defaultTemplate names still runs a guest of about BURST_MB once its capture at BURST_MB is baked; a lone
    create of any other template keeps the RAM it asked for; both settings are put back as they were."""
    if b._is_prod(ctx):
        raise Skip("production: the check never changes an org's setting there")
    admin = b._operator_key(ctx)
    if not admin:
        raise Skip(f"needs the operator key (meta.admin_key_file): {SCOPE} is per org and off by default")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    entry = _own_entry(ctx, admin, org)
    default_name = entry.get("defaultTemplate") if isinstance(entry.get("defaultTemplate"), str) else None
    ctx.metric("burst_ram_scope_default_template", default_name or "unset")
    # The undo exists before the PATCH: a PATCH that commits but whose answer is lost is still put back.
    undo_body = _undo_body(entry)
    undo = lambda: b._patch(ctx, admin, org, undo_body)  # noqa: E731
    granted, failed = False, None
    try:
        granted = True
        b._patch(ctx, admin, org, {"set": {b.FIELD: b.BURST_MB, SCOPE: True}})
        request_pause(ctx, b.SETTLE_S)
        sid, sb, mem, _ = b._lone_create(ctx)
        asked = b._ram(sb)
        if asked is None or asked >= b.BURST_MB:
            raise Skip(f"the org's default create has {asked} MB, not below the grant's {b.BURST_MB}: nothing to burst")
        stateful, tid = b._template_stateful(ctx, sb)
        name = _template_name(ctx, tid) if tid else None
        is_default = _names_default(default_name, tid, name)
        ctx.metric("burst_ram_scope_template_is_default", is_default)
        if stateful and not is_default:
            ctx.metric("burst_ram_scope_other_memtotal_mb", mem)
            b._keeps_own_ram(sid, sb, mem, asked, f"a lone create of {name or tid}, which the org's defaultTemplate "
                             f"({default_name or 'unset'}) does not name, under a {b.BURST_MB} MB grant scoped to it")
            ctx.delete(sid)
            if default_name is not None or not name:
                ctx.note(f"the org's defaultTemplate {default_name!r} names another template than {tid}: checked only "
                         f"that this one keeps its RAM")
            else:
                # The org names none: name this template its default, so its creates come under the scope.
                b._patch(ctx, admin, org, {"set": {"defaultTemplate": name}})
                request_pause(ctx, b.SETTLE_S)
                sid, sb, mem, _ = b._lone_create(ctx)
                is_default = True
        if not stateful:
            b._keeps_own_ram(sid, sb, mem, asked, f"a lone cold boot of {asked} MB under a scoped {b.BURST_MB} MB grant")
            ctx.note(f"the org's default create ({tid}) has no stateful capture: checked that a cold boot keeps its RAM")
            ctx.delete(sid)
        elif is_default:
            if b._burst(sb) in (None, 0):
                # Placed before the capture at BURST_MB was on its host: no burst, the ask's guest.
                b._keeps_own_ram(sid, sb, mem, asked, "a create placed on a host without the capture at the grant's RAM")
                ctx.delete(sid)
                waited = 0
                while not b._capture_baked(ctx, admin, tid):
                    if waited >= b.BAKE_WAIT_S:
                        raise Fail(f"no host has the capture of its default template {tid} at {b.BURST_MB} MB "
                                   f"{b.BAKE_WAIT_S} s after a grant scoped to it")
                    b._sleep(b.BAKE_POLL_S)
                    waited += b.BAKE_POLL_S
                sid, sb, mem, _ = b._lone_create(ctx)
            ctx.metric("burst_ram_scope_default_memtotal_mb", mem)
            if not (b.BURST_MB * 0.85 <= mem <= b.BURST_MB * 1.02) or b._burst(sb) != b.BURST_MB:
                raise Fail(f"{sid}: a lone {asked} MB create of the org's default template {name} under a {b.BURST_MB} MB "
                           f"grant scoped to it has MemTotal {mem} MiB (burst_ram_mb {b._burst(sb)!r}), want about {b.BURST_MB}")
            ctx.delete(sid)
        err = b._undo_with_retry(undo)
        granted = False
        if err is not None:
            raise Fail(f"could not put back {b.FIELD} and {SCOPE} for org {org} ({undo_body}): {err}")
    except BaseException as e:
        failed = e
        raise
    finally:
        if granted:
            err = b._undo_with_retry(undo)
            if err is not None:
                if failed is None:
                    raise Fail(f"could not put back {b.FIELD} and {SCOPE} for org {org} ({undo_body}): {err}")
                ctx.note(f"also could not put back {b.FIELD} and {SCOPE} for org {org} ({undo_body}): {err}")
