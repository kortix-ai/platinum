"""Which app a charge is for, as an organization that was granted Apps reads its bill."""
import time

from checks_apps import IMAGE, apps_on
from core import Fail, Skip, check

METERED_S = 300  # usage is sampled about once a minute, a deleted VM's last minutes with its delete
SETTLED_S = 240  # the feed holds a charge back until it is two minutes old


@check("apps.charge_names_app", "billing", kind="correctness", cost="light", serial=True)
def charge_names_app(ctx):
    """The usage per sandbox and the charges feed name the app its VMs ran for, the one a deploy replaced too, and no
    app for a sandbox its owner made from the app's own image and tagged as its VM. The feed is read as far as it carries
    these sandboxes: some deployments settle compute as periods, which the usage per sandbox reports and the feed does
    not."""
    since = int(time.time() * 1000) - 60_000
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        serving = lambda: apps.call("GET", f"/{a['id']}")["currentSandboxId"]
        image = apps.live(a["id"], a["deployment"]["id"])["templateId"]
        first = serving()
        other, _ = ctx.create(template=image, metadata={"app_id": a["id"], "platinum_app_id": a["id"]})
        apps.live(a["id"], apps.call("POST", f"/{a['id']}/deploy")["deployment"]["id"])
        second = serving()
        if first == second:
            raise Fail("a deploy put the app on the VM it had")
        app = {"id": a["id"], "slug": a["slug"]}
        want = {first: app, second: app, other: None}

        def usage():
            code, b, _ = ctx.req("GET", f"/v1/billing/usage?group=sandbox&since_ms={since}&limit=1000")
            if code != 200:
                raise Fail(f"GET /v1/billing/usage?group=sandbox -> {code}: {str(b)[:160]}")
            return {r["sandbox_id"]: r for r in b["by_sandbox"] if r["sandbox_id"] in want}

        end = time.monotonic() + METERED_S
        while len(rows := usage()) < len(want):
            if time.monotonic() > end:
                if not rows:
                    raise Skip(f"no usage of any of {len(want)} sandboxes within {METERED_S} s: this deployment meters none")
                raise Fail(f"within {METERED_S} s only {sorted(rows)} of {sorted(want)} have a row of usage")
            time.sleep(10)
        for sid, named in want.items():
            if "app" not in rows[sid] or rows[sid]["app"] != named:
                raise Fail(f"the usage of {sid} names {rows[sid].get('app')!r}, want {named}")
        ctx.metric("app_usage_rows_named", 2)

        # Charges have ids, not times, to start from: the feed is read from the last event it had before this check's.
        named = _feed(ctx, want, time.monotonic() + SETTLED_S)
        ctx.metric("app_charges_named", named)
        if not named:
            ctx.note("no charge of the app's VMs on the feed: this deployment settles their use as periods")


def _feed(ctx, want, end):
    """How many charges of these sandboxes the feed has, each naming what it should. Reads on until one of the app's is there or `end`."""
    cursor, named = "", 0
    while True:
        code, b, _ = ctx.req("GET", f"/v1/billing/events?include=app&limit=500{cursor and '&cursor=' + cursor}")
        if code != 200:
            raise Fail(f"GET /v1/billing/events?include=app -> {code}: {str(b)[:160]}")
        for e in b["events"]:
            sid = e.get("sandbox_id")
            if "app" not in e or (sid in want and e["app"] != want[sid]):
                raise Fail(f"charge {e['id']} of {sid} names {e.get('app', 'nothing')!r}, want {want.get(sid)}")
            named += sid in want and want[sid] is not None
        if b["events"]:
            cursor = b["events"][-1]["cursor"]
        if not b["next_cursor"]:
            if named or time.monotonic() > end:
                return named
            time.sleep(15)
