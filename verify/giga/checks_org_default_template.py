"""An org's own default template (limits.org_overrides[org].defaultTemplate).

A create that names no template boots the template the org's setting names (its own row first, then a global one),
in place of the environment's default (`pt-base`, defaultTemplate.ts). Setting it takes the target's operator
credential (meta.admin_key_file), like browsers.proxy_targeting; the org's old value is put back afterwards, or
the field unset when it had none.
"""
from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browser_proxy_targeting import _org, org_override

ENV_DEFAULT = "pt-base"


def _template(ctx, name):
    """The template of that name this org sees (its own or a global one), paged out of the list: GET
    /v1/templates/:id takes an id, not a name (release gate ee086e465 answered 404 for the name)."""
    seen, offset = 0, 0
    while offset <= 5000:
        code, b, _ = ctx.req("GET", f"/v1/templates?limit=200&offset={offset}")
        if code != 200 or not isinstance(b, (dict, list)):
            raise Fail(f"GET /v1/templates?offset={offset} -> HTTP {code}: {str(b)[:160]}")
        # A plain list by default; {rows, has_more} on the paginated form.
        rows = [t for t in (b.get("rows", []) if isinstance(b, dict) else b) if isinstance(t, dict)]
        more = b.get("has_more") if isinstance(b, dict) else len(rows) >= 200
        seen += len(rows)
        mine = [t for t in rows if t.get("name") == name and t.get("id")]
        if mine:
            ready = [t for t in mine if t.get("state") in (None, "ready")]
            return (ready or mine)[0]
        if not more or not rows:
            break
        offset += len(rows)
    raise Fail(f"no template named {name} among the {seen} this org lists")


@check("sandbox.org_default_template", "lifecycle", kind="correctness", cost="light", serial=True)
def org_default_template(ctx):
    """With the org's defaultTemplate naming this target's template, a create that names none boots that template."""
    key = _operator_key(ctx)
    if not key:
        raise Skip("this target gives no operator credential (meta.admin_key_file) to set the org setting")
    name = ctx.t.template
    if name == ENV_DEFAULT:
        raise Skip(f"this target's template is the environment default ({ENV_DEFAULT}): a create would boot it either way")
    want = _template(ctx, name)
    if want.get("state") not in (None, "ready"):
        raise Fail(f"template {name} is {want.get('state')!r}, not ready")
    org = _org(ctx)
    ctx.reserve()
    with org_override(ctx, key, org, "defaultTemplate", name):
        code, b, ms = ctx.req("POST", "/v1/sandboxes", {"cpu": ctx.t.shape[0], "ram_mb": ctx.t.shape[1],
                                                        "disk_gb": ctx.t.shape[2], "metadata": {"giga_run": ctx.run_id},
                                                        "wait": True}, timeout=180)
        if code not in (200, 201) or not isinstance(b, dict) or not b.get("id"):
            raise Fail(f"create naming no template, with defaultTemplate={name} -> HTTP {code}: {str(b)[:200]}")
        ctx.adopt(b["id"])
        ctx.time("create_default_api", ms)
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{b['id']}")
        if code != 200 or not isinstance(s, dict):
            raise Fail(f"GET /v1/sandboxes/{b['id']} -> HTTP {code}: {str(s)[:160]}")
        if s.get("templateId") != want["id"]:
            raise Fail(f"a create naming no template with defaultTemplate={name} booted {s.get('templateId')} "
                       f"({s.get('templateName')}), not {name} ({want['id']})")
        if s.get("state") != "running":
            raise Fail(f"the default create reads {s.get('state')!r}, not running")
