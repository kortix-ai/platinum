"""flags.template_lookup_single_flight (apps/api/src/templateLookup.ts SINGLE-FLIGHT): a burst of creates that
misses the 5 s template cache together shares one template read per (org, template). The check drives what a
user sees of it: with the flag on, a cold burst of creates all run, each on the template its name resolves to,
and no create is told the template is missing. The flag's old value is put back."""
import concurrent.futures as cf
import os

from core import Fail, Skip, check, request_pause

FLAG = "flags.template_lookup_single_flight"
BURST = 8          # concurrent creates: enough to miss the cache together, small for the lane's budget
COLD_S = 6         # lookupTemplate's cache lives 5 s: wait it out so the burst starts cold


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _set(ctx, key, value):
    """PUT (True) or DELETE (None: back to the code default, off) the flag; the value it had before."""
    method, body = ("PUT", {"value": value}) if value is not None else ("DELETE", None)
    code, b, _ = ctx.req(method, f"/internal/admin/config/{FLAG}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204):
        raise Fail(f"{method} /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")
    return b.get("old") if isinstance(b, dict) else None


def template_of(b):
    b = b if isinstance(b, dict) else {}
    return b.get("template_id") or b.get("templateId")


@check("create.template_lookup_burst", "lifecycle", kind="correctness", cost="light", serial=True)
def template_lookup_burst(ctx):
    """flags.template_lookup_single_flight on: a cold burst of creates of one template all run on that template."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    old = _set(ctx, key, True)
    ctx.metric("flag_old", old if isinstance(old, bool) else "unset")
    try:
        request_pause(ctx, COLD_S)
        with cf.ThreadPoolExecutor(BURST) as pool:
            made = [f.result()[0] for f in [pool.submit(ctx.create) for _ in range(BURST)]]
        seen = set()
        for sid in made:
            code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
            if code != 200:
                raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
            seen.add(template_of(b))
        if len(seen) != 1 or None in seen:
            raise Fail(f"a burst of {BURST} creates of {ctx.t.template!r} ran on {sorted(map(str, seen))}, not one template")
        tid = next(iter(seen))
        code, t, _ = ctx.req("GET", f"/v1/templates/{tid}")
        if code != 200 or not isinstance(t, dict):
            raise Fail(f"GET /v1/templates/{tid} -> {code}: {str(t)[:160]}")
        asked = ctx.t.template.strip().lower()
        if asked not in (str(t.get("name", "")).lower(), str(t.get("id", "")).lower()):
            raise Fail(f"the burst asked for {ctx.t.template!r} and ran on {t.get('name')!r} ({tid})")
        ctx.metric("template_lookup_burst_creates", len(made))
    finally:
        _set(ctx, key, True if old is True else None)
