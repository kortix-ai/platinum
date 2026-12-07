"""An org granted inlineStateful gets warm inline-image templates (config.ts inlineStatefulEnabled).

A create from an `image` spec boots the org's `inline-<spec hash>` template. Granted, that template is
capture='stateful' (built so, or made so when a create resolves one built before the grant), so the seed baker
captures a warm memory image and later creates restore it instead of cold-booting the disk. The grant takes the
target's operator credential (meta.admin_key_file), like sandbox.org_default_template; the org's old value is put
back afterwards, or the field unset when it had none.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, org_override

# A small public image, pinned (a floating tag is refused): one build per lane, then cached per org and region.
IMAGE = {"base_image": "alpine:3.20", "steps": []}
STATEFUL_WAIT_S = 30


@check("sandbox.inline_stateful", "lifecycle", kind="correctness", cost="heavy", serial=True)
def inline_stateful(ctx):
    """With the org's inlineStateful grant, the template an image create boots is capture='stateful'."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to grant inlineStateful")
    org = _org(ctx)
    ctx.reserve()
    with org_override(ctx, key, org, "inlineStateful", True):
        code, b, ms = ctx.req("POST", "/v1/sandboxes", {"image": IMAGE, "cpu": 1, "ram_mb": 512, "disk_gb": 2,
                                                        "metadata": {"giga_run": ctx.run_id}, "wait": True}, timeout=600)
        if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"create from image {IMAGE['base_image']} -> HTTP {code}: {str(b)[:200]}")
        ctx.adopt(b["id"])
        ctx.time("create_inline_image_api", ms)
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}")
        tpl = s.get("templateId") if code == 200 and isinstance(s, dict) else None
        if not tpl:
            raise Fail(f"GET /v1/sandboxes/{b['id']} -> HTTP {code}: names no templateId: {str(s)[:160]}")
        # A template built before the grant is made stateful off the create's path: read it until it is.
        end = time.monotonic() + STATEFUL_WAIT_S
        while True:
            code, t, _ = ctx.req("GET", f"/v1/templates/{tpl}")
            capture = t.get("capture") if code == 200 and isinstance(t, dict) else None
            if capture == "stateful":
                break
            if time.monotonic() > end:
                raise Fail(f"the inline template {tpl} ({(t or {}).get('name')}) a granted org's image create booted is "
                           f"capture={capture!r}, not 'stateful', {STATEFUL_WAIT_S} s after the create")
            time.sleep(2)
