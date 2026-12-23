"""GET /v1/sandboxes?name= finds one sandbox by its exact name."""
from core import Fail, check


@check("sandbox.list_by_name", "sandbox", kind="correctness", cost="light")
def list_by_name(ctx):
    """The list with name= holds the sandbox of exactly that name and no other, in both shapes; a blank name is a 400."""
    name = f"giga name-{ctx.run_id}"[:63].rstrip()
    sid, _ = ctx.create(wait=False, name=name)

    def listed(want, shape="paginated=true&limit=200&"):
        code, body, _ = ctx.req("GET", f"/v1/sandboxes?{shape}name={want.replace(' ', '%20')}", timeout=30)
        return code, body

    code, page = listed(name)
    if code != 200 or [r.get("id") for r in page.get("rows", [])] != [sid] or page.get("total") != 1 or page.get("has_more") is not False:
        raise Fail(f"name={name!r} -> {code}, not the one sandbox {sid}: {str(page)[:200]}")
    code, rows = listed(name, "")
    if code != 200 or [r.get("id") for r in rows] != [sid]:
        raise Fail(f"without paginated, name={name!r} -> {code}: {str(rows)[:200]}")
    for other in (name.upper(), name[:-1], name + "x" if len(name) < 63 else name[1:]):
        code, page = listed(other)
        if code != 200 or page.get("rows") != [] or page.get("total") != 0:
            raise Fail(f"name={other!r} is no sandbox's name, but -> {code}: {str(page)[:200]}")
    for bad in ("", "x" * 64):
        code, body = listed(bad)
        if code != 400 or body.get("code") != "invalid_name":
            raise Fail(f"a name of {len(bad)} characters -> {code}, not 400 invalid_name: {str(body)[:200]}")
    ctx.metric("sandboxes_listed_by_name", 1)
