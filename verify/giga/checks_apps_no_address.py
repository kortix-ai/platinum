"""An app with no address (access_mode "none"): a queue worker, a bot, a database. It runs as any app does, and nothing leads to it."""
from urllib.parse import urlsplit

from checks_apps import IMAGE, _name, _until, apps_on
from core import Fail, check


@check("apps.no_address", "lifecycle", kind="correctness", cost="light", serial=True)
def no_address(ctx):
    """An app made with access "none" goes live, has no URL and takes no domain. An app that is up loses its address with one edit, keeps its VM, and gets the same address back with another."""
    with apps_on(ctx) as apps:
        source = {"kind": "image", "image": IMAGE}
        bot, web = apps.create(source, access_mode="none"), apps.create(source)
        for a in (bot, web):
            apps.live(a["id"], a["deployment"]["id"])
        look = lambda a: apps.call("GET", f"/{a['id']}")
        url = look(web)["url"]
        host = urlsplit(url).netloc
        visit = lambda name: apps.visit({"url": f"//{name}"})[0]

        seen = look(bot)
        if seen["url"] or seen["state"] != "running":
            raise Fail(f"an app with no address is {seen['state']} and says its URL is {seen['url']!r}")
        if visit(host.replace(web["slug"], bot["slug"], 1)) != 404:
            raise Fail("the name of an app with no address leads somewhere")
        code, b, _ = ctx.req("POST", f"/v1/apps/{bot['id']}/domains", {"hostname": f"{_name(ctx)}.example.com"}, retry_503=False)
        if code != 409 or "app_has_no_address" not in str(b):
            raise Fail(f"a domain for an app with no address -> HTTP {code}, want 409: {str(b)[:300]}")

        vm = look(web)["currentSandboxId"]
        answered = lambda: sum(visit(host) == 200 for _ in range(20))
        before = answered()
        ctx.metric("apps_address_answered_before", before)
        if before != 20:
            raise Fail(f"an app that is up answered {before} of 20 visits at its address")
        apps.call("PATCH", f"/{web['id']}", {"access_mode": "none"})
        _until("the address to be gone", lambda: visit(host) == 404, 10)
        after = answered()
        ctx.metric("apps_address_answered_after", after)
        if after:
            raise Fail(f"{after} of 20 visits reached an app whose address was taken away")
        seen = look(web)
        if seen["url"] or seen["state"] != "running" or seen["currentSandboxId"] != vm:
            raise Fail(f"without its address the app is {seen['state']}, its URL {seen['url']!r}, its VM {'the same' if seen['currentSandboxId'] == vm else 'another'}")
        apps.call("PATCH", f"/{web['id']}", {"access_mode": "public"})
        _until("the address to be back", lambda: visit(host) == 200, 10)
        if look(web)["url"] != url:
            raise Fail("the app has another address than before")
