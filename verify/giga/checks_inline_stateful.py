"""An org granted inlineStateful gets warm inline-image templates (config.ts inlineStatefulEnabled).

A create from an `image` spec boots the org's `inline-<spec hash>` template. Granted, that template is
capture='stateful' (built so, or made so when a create resolves one built before the grant), the seed baker
captures its warm memory image, and a later create with no env restores it ("via": "restore") instead of
cold-booting the disk. The grant takes the target's operator credential (meta.admin_key_file), like
sandbox.org_default_template; the org's old value is put back afterwards, or the field unset when it had none.

Each run builds its own image (a step naming the run), so a template one run made stateful never answers for
the next: a run on a build without the change fails instead of passing on an earlier run's template.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, org_override

# Each control-plane node rereads limits.org_overrides every 20 s (config.ts): the grant is waited out first.
CONFIG_REREAD_S = 25
STATEFUL_WAIT_S = 30
# The seed baker's pass that captures the warm image, then a create that restores it.
RESTORE_WAIT_S = 600


def _create(ctx, image, name):
    code, b, ms = ctx.req("POST", "/v1/sandboxes", {"image": image, "cpu": 1, "ram_mb": 512, "disk_gb": 2,
                                                    "metadata": {"giga_run": ctx.run_id, "giga_step": name},
                                                    "wait": True}, timeout=600)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"{name}: create from image {image['base_image']} -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    return b, ms


@check("sandbox.inline_stateful", "lifecycle", kind="correctness", cost="heavy", serial=True)
def inline_stateful(ctx):
    """With the org's inlineStateful grant, an image's template turns stateful and a later create restores it."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to grant inlineStateful")
    org = _org(ctx)
    image = {"base_image": "alpine:3.20", "steps": [{"op": "run", "cmd": f"echo giga-{ctx.run_id} > /etc/giga-run"}]}
    ctx.reserve()
    with org_override(ctx, key, org, "inlineStateful", True):
        time.sleep(CONFIG_REREAD_S)
        b, ms = _create(ctx, image, "first")
        ctx.time("create_inline_image_build_api", ms)
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}")
        tpl = s.get("templateId") if code == 200 and isinstance(s, dict) else None
        if not tpl:
            raise Fail(f"GET /v1/sandboxes/{b['id']} -> HTTP {code}: names no templateId: {str(s)[:160]}")
        ctx.req("DELETE", f"/v1/sandboxes/{b['id']}", timeout=120)
        end = time.monotonic() + STATEFUL_WAIT_S
        while True:
            code, t, _ = ctx.req("GET", f"/v1/templates/{tpl}")
            capture = t.get("capture") if code == 200 and isinstance(t, dict) else None
            if capture == "stateful":
                break
            if time.monotonic() > end:
                raise Fail(f"the inline template {tpl} a granted org's image create built is capture={capture!r}, "
                           f"not 'stateful', {STATEFUL_WAIT_S} s after the create")
            time.sleep(2)
        # A create with no env restores the warm image once the baker has captured it.
        end = time.monotonic() + RESTORE_WAIT_S
        n = 0
        while True:
            n += 1
            r, rms = _create(ctx, image, f"restore-{n}")
            via = r.get("via")
            ctx.req("DELETE", f"/v1/sandboxes/{r['id']}", timeout=120)
            if via == "restore":
                ctx.time("create_inline_image_restore_api", rms)
                ctx.note(f"restored on create {n} ({rms} ms)")
                break
            if time.monotonic() > end:
                raise Fail(f"no create of the stateful inline template {tpl} restored its warm image within "
                           f"{RESTORE_WAIT_S} s ({n} creates, last via={via!r})")
            time.sleep(20)
