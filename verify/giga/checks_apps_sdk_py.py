"""Apps as a user of the Python SDK works with them. Beside checks_apps.py, whose rules hold here too."""
import asyncio
import inspect
import os
import sys
import time
import uuid

from checks_apps import IMAGE, _name, _named, _until, apps_on
from checks_apps_alerts import alert_kinds
from checks_apps_observe import STORED_S, Printing, Tracing, _iso, _needs_store
from checks_apps_telemetry import _missing
from checks_apps_vms import _two
from core import Fail, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))
WORDS = ["node", "", " a  b ", "it's", "$HOME `id`", "two\nlines", "-x", "é"]


async def do(call):
    """The answer of a call on the sync client, or on the async one."""
    return await call if inspect.isawaitable(call) else call


async def _life(pt, slug, saw):
    """An app from its first release to its end. What each step saw goes into ``saw``."""
    from platinum import NotFoundError, ValidationError

    a = await do(pt.apps.create(slug=slug, port=80, source={"kind": "image", "image": IMAGE}, runtime_env={"MODE": "a", "KEY": {"value": "s", "secret": True}}, wait_for_live=True))
    saw["create"] = a["deployment"]["status"]
    b = await do(pt.apps.update(a["id"], access_mode="password", access_secret="correct horse", replicas=2))
    saw["no release for access and replicas"] = ("deployment" not in b, b["access_mode"], b["replicas"])
    await do(pt.apps.update(a["id"], start_cmd=WORDS))
    saw["start_cmd word for word"] = (await do(pt.apps.get(a["id"])))["start_cmd"] == WORDS
    try:
        await do(pt.apps.update(a["id"], start_cmd=["-x"]))
    except ValidationError as e:
        saw["refused by the API"] = e.status
    await do(pt.apps.update(a["id"], start_cmd=None, replicas=1))
    e = await do(pt.apps.update(a["id"], env_mode="merge", runtime_env={"ADDED": "1", "MODE": None}, wait_for_live=True))
    saw["merge"] = (e["deployment"]["status"], e["start_cmd"], e["runtime_env"])
    newest = (await do(pt.apps.deployments(a["id"])))[0]
    saw["the release"] = (newest["id"] == e["deployment"]["id"], (await do(pt.apps.get_deployment(a["id"], newest["id"])))["seq"] == newest["seq"],
                          (await do(pt.apps.deployment_logs(a["id"], newest["id"])))["done"])
    back = await do(pt.apps.rollback(a["id"], wait_for_live=True))
    saw["rollback"] = (back["deployment"]["status"], (await do(pt.apps.get(a["id"])))["auto_deploy_paused_by"])
    await do(pt.apps.delete(a["id"]))
    try:
        await do(pt.apps.get(a["id"]))
    except NotFoundError as gone:
        saw["deleted"] = gone.status


LIFE = {"create": "live", "no release for access and replicas": (True, "password", 2), "start_cmd word for word": True, "refused by the API": 400,
        "merge": ("live", None, {"KEY": {"secret": True}, "ADDED": {"secret": False, "value": "1"}}), "the release": (True, True, True),
        "rollback": ("live", "rollback"), "deleted": 404}


def _both(ctx, metric, flow, want):
    """Runs ``flow`` on the sync client, then on the async one, each with an app name of its own, and compares what it saw."""
    from platinum import AsyncPlatinum, Platinum, PlatinumError

    async def on_async(slug, saw):
        async with AsyncPlatinum(token=ctx.t.key, api_url=ctx.t.api) as pt:
            await flow(pt, slug, saw)

    async def on_sync(slug, saw):
        with Platinum(token=ctx.t.key, api_url=ctx.t.api) as pt:
            await flow(pt, slug, saw)

    with apps_on(ctx) as apps:
        for client, run in (("sync", on_sync), ("async", on_async)):
            slug, saw, said = _name(ctx), {}, ""
            try:
                asyncio.run(run(slug, saw))
            except (PlatinumError, AttributeError, TypeError, KeyError) as e:
                said = f"; stopped at {type(e).__name__}: {str(e)[:200]}"
            finally:
                _named(apps, slug)  # still there only if the flow stopped half way
            ctx.metric(f"{metric}_{client}_steps", sum(saw.get(k) == v for k, v in want.items()))
            if said or saw != want:
                raise Fail(f"{client}: {({k: v for k, v in saw.items() if v != want[k]})}, not seen: {[k for k in want if k not in saw]}{said}")


@check("apps.sdk_py", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py(ctx):
    """This revision's Python SDK, sync and async: it makes an app and waits until it is live, sets access and the number of
    VMs without a release, gives it a start command word for word, merges variables, rolls back and deletes it."""
    _both(ctx, "apps_sdk_py", _life, LIFE)


async def _run_in(pt, slug, saw):
    from platinum import ConflictError

    a = await do(pt.apps.create(slug=slug, port=80, source={"kind": "image", "image": IMAGE}, wait_for_live=True))
    x = await do(pt.apps.exec(a["id"], ["sh", "-c", 'printf %s "$V"; echo no >&2; exit 7'], env={"V": "a 'b' $(id)"}))
    saw["exec"] = (x["exit_code"], x["stdout"], x["stderr"], x["truncated"])
    saw["logs"] = isinstance((await do(pt.apps.logs(a["id"], lines=5)))["logs"], str)
    m = await do(pt.apps.metrics(a["id"], range="24h"))
    saw["metrics"] = (isinstance(m["points"], list), "mem_limit_mb" in m)
    await do(pt.apps.stop(a["id"]))
    try:
        await do(pt.apps.exec(a["id"], ["true"]))
    except ConflictError as e:
        saw["stopped"] = (e.code, e.body["state"])
    await do(pt.apps.delete(a["id"]))


@check("apps.sdk_py_exec", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_exec(ctx):
    """This revision's Python SDK, sync and async, runs a command in an app with its words, variables, output and exit code
    kept, reads the app's output and its metrics, and is told that a stopped app runs none."""
    _both(ctx, "apps_sdk_py_exec", _run_in, {"exec": (7, "a 'b' $(id)", "no\n", False), "logs": True, "metrics": (True, True), "stopped": ("not_running", "stopped")})


async def _names(pt, slug, saw):
    """An app without a source: nothing is deployed, so this needs no VM."""
    from platinum import NotFoundError, ValidationError

    a = await do(pt.apps.create(slug=slug, port=80))
    # As in apps.domain_added: nobody taking this check controls the DNS of example.com, so it can never verify.
    d = await do(pt.apps.domains.add(a["id"], f" {slug}.example.com "))
    saw["add"] = (d["hostname"] == f"{slug}.example.com", d["status"], d["dns_instructions"]["txt"]["host"] == f"_platinum-verify.{slug}.example.com")
    try:
        await do(pt.apps.domains.verify(a["id"], d["id"]))
    except ValidationError as e:
        saw["verify"] = (e.status, e.code)
    listed = [x["id"] for x in await do(pt.apps.domains.list(a["id"]))] == [d["id"]]
    await do(pt.apps.domains.remove(a["id"], d["id"]))
    saw["list and remove"] = (listed, await do(pt.apps.domains.list(a["id"])))
    saw["connections"] = isinstance((await do(pt.apps.connections.list()))["connections"], list)
    for name, call in (("repos", pt.apps.connections.repos), ("delete", pt.apps.connections.delete)):
        try:
            await do(call("gc_none"))
        except NotFoundError as e:
            saw[f"{name} of no connection"] = e.status
    try:
        saw["install link"] = "installations/new" in (await do(pt.apps.github_install()))["url"]
    except ValidationError as e:  # no GitHub App on this target, or a key that is of no person
        saw["install link"] = e.code in ("github_app_unconfigured", "user_required")
    await do(pt.apps.delete(a["id"]))


@check("apps.sdk_py_domains", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_domains(ctx):
    """This revision's Python SDK, sync and async, adds a hostname, is told which record is missing, lists and removes it, and
    reads the organization's git connections."""
    _both(ctx, "apps_sdk_py_domains", _names, {"add": (True, "pending", True), "verify": (422, "txt_missing"), "list and remove": (True, []), "connections": True,
                                               "repos of no connection": 404, "delete of no connection": 404, "install link": True})


async def _previews(pt, slug, saw):
    """An app without a source: nothing is deployed, so this needs no VM."""
    from platinum import PlatinumError

    a = await do(pt.apps.create(slug=slug, port=80))
    try:
        p = await do(pt.apps.previews.list(a["id"]))
        saw["list"] = {"on": p["enabled"], "total": p["total"], "listed": len(p["pull_requests"]), "priced": p["estimate"]["running_usd_per_hour"] >= 0}
    except PlatinumError as e:
        saw["list"] = e.code
    try:
        await do(pt.apps.previews.deploy(a["id"], 7))
    except PlatinumError as e:
        saw["deploy"] = (e.code, e.body.get("reason"))
    if (saw["list"], saw["deploy"][0]) == ("region_unsupported",) * 2:  # not available yet where this target is
        saw.update(OFF)
    await do(pt.apps.delete(a["id"]))


OFF = {"list": {"on": False, "total": 0, "listed": 0, "priced": True}, "deploy": ("no_preview", "off")}


@check("apps.sdk_py_previews", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_previews(ctx):
    """This revision's Python SDK, sync and async, reads the previews of an app that has none turned on, with what one would
    cost, and is told why a pull request of it is not deployed; where previews are not available yet it is told that."""
    _both(ctx, "apps_sdk_py_previews", _previews, OFF)


async def _alerts(pt, slug, saw):
    """An app without a source: nothing is deployed, so this needs no VM, and nothing is measured that could go off."""
    from platinum import NotFoundError, ValidationError

    def rule(x):
        return (x["on"], x["threshold"], x["for_minutes"], x["is_default"])
    a = await do(pt.apps.create(slug=slug, port=80))
    before = {x["kind"]: x for x in (await do(pt.apps.alerts.list(a["id"])))["alerts"]}
    saw["list"] = (sorted(before), {x["is_default"] for x in before.values()})
    saw["set"] = rule(await do(pt.apps.alerts.set(a["id"], "cpu", on=True, threshold=80, for_minutes=5)))
    off = await do(pt.apps.alerts.set(a["id"], "cpu", on=False))
    saw["off, and the rest kept"] = (off["state"], rule(off))
    saw["reset"] = rule(await do(pt.apps.alerts.reset(a["id"], "cpu"))) == rule(before["cpu"])
    try:
        await do(pt.apps.alerts.set(a["id"], "deploy_failed", threshold=5))
    except ValidationError as e:
        saw["a threshold where there is none"] = e.status
    try:
        await do(pt.apps.alerts.reset(a["id"], "no_such_alert"))
    except NotFoundError as e:
        saw["no such alert"] = e.status
    await do(pt.apps.delete(a["id"]))


@check("apps.sdk_py_alerts", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_alerts(ctx):
    """This revision's Python SDK, sync and async, lists an app's alerts, one of each kind the API names, changes one a field
    at a time, turns it off and puts it back to its default, and is told about a field or an alert that is not there."""
    _both(ctx, "apps_sdk_py_alerts", _alerts, {"list": (alert_kinds(), {True}), "set": (True, 80, 5, False), "off, and the rest kept": ("off", (False, 80, 5, False)),
                                               "reset": True, "a threshold where there is none": 400, "no such alert": 404})


async def _log_targets(pt, slug, saw):
    """An app without a source: nothing is deployed, so this needs no VM, and no line is sent. `log_targets.test` would send one,
    so it is in packages/sdk-py/tests/test_apps.py alone."""
    from platinum import ValidationError

    def shown(t):
        return (t["host"], t["header_names"], t["status"])
    a = await do(pt.apps.create(slug=slug, port=80))
    to, headers = pt.apps.log_targets, {"authorization": "Bearer giga-the-token"}
    try:
        await do(to.create(format="jsonl", url=f"https://{a['url'].split('/')[2]}/", headers=headers, app_id=a["id"]))
    except ValidationError as e:
        saw["an address of ours"] = e.code
    t = await do(to.create(format="jsonl", url="https://1.1.1.1/giga-in-the-url", headers=headers, app_id=a["id"]))
    try:
        saw["create"] = shown(t)
        try:
            await do(to.update(t["id"], url="https://1.0.0.1/"))
        except ValidationError as e:
            saw["a new address alone"] = e.code
        now = await do(to.update(t["id"], url="https://1.0.0.1/", headers={"x-key": "giga-the-token"}))
        saw["update"] = shown(now)
        every = await do(to.list())
        saw["list"] = ([x for x in every["log_targets"] if x["id"] == t["id"]] == [now], "giga-" in repr([t, now, every]).replace(slug, ""))
    finally:
        saw["delete"] = await do(to.delete(t["id"]))
    saw["gone"] = t["id"] not in [x["id"] for x in (await do(to.list()))["log_targets"]]
    await do(pt.apps.delete(a["id"]))


@check("apps.sdk_py_log_targets", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_log_targets(ctx):
    """This revision's Python SDK, sync and async, sets where the logs of an app go, changes and deletes it, is told why an app's own address or a new address without the headers is refused, and is never answered the token."""
    with apps_on(ctx):
        code, before, _ = ctx.req("GET", "/v1/apps/log-targets", retry_503=False)
        if code == 404 and before.get("code") == "telemetry_off":
            raise _missing(ctx, before)
        if code != 200 or len(before["log_targets"]) >= before["limit"]:
            raise Fail(f"GET /v1/apps/log-targets -> HTTP {code}: {str(before)[:300]}; this check needs one free place")
        _both(ctx, "apps_sdk_py_log_targets", _log_targets,
              {"an address of ours": "bad_url", "create": ("1.1.1.1", ["authorization"], "no_data"), "a new address alone": "headers_required",
               "update": ("1.0.0.1", ["x-key"], "no_data"), "list": (True, False), "delete": {"ok": True}, "gone": True})


async def _reads(pt, p, t, word, trace, saw):
    from platinum import NotFoundError, ValidationError
    app, until = p.app["id"], _iso(time.time())

    async def lines(**more):
        return await do(pt.apps.logs_search(app, q=word, until=until, **more))
    every, one = (await lines(vm=p.vm, release=1))["lines"], await lines(limit=1)
    pages = [one, await lines(limit=1, cursor=one["older"])]
    saw["search"] = (len(every) > 1 and all(word in x["text"] and x["vm"] == p.vm for x in every), [[x["id"] for x in every].index(page["lines"][0]["id"]) for page in pages])
    live = await do(pt.apps.logs_search(app, tail=(await do(pt.apps.logs_search(app)))["tail"]))
    saw["tail"] = (live["more"], type(live["tail"]))
    saw["summary"] = [(await do(pt.apps.logs_summary(app, q=word, until=until, release=n)))["total"] for n in (1, 2)] == [len(every), 0]
    saw["requests"] = (len((await do(pt.apps.requests(app, range="1h")))["points"]), (await do(pt.apps.requests(app, release=2)))["total"]["requests"])
    saw["traces"] = [[x["id"] == trace for x in (await do(pt.apps.traces(t.app["id"], route="GET /giga/:id", errors=True, min_ms=ms, sort="slow")))["traces"]] for ms in (500, 5000)]
    saw["trace"] = [x["name"] for x in (await do(pt.apps.trace(t.app["id"], trace)))["spans"]]
    saw["telemetry"] = sorted(x["signal"] for x in (await do(pt.apps.telemetry(app)))["signals"])
    try:
        await do(pt.apps.trace(t.app["id"], "0" * 32))
    except NotFoundError as e:
        saw["no such trace"] = e.code
    try:
        await do(pt.apps.requests(app, range="2h"))
    except ValidationError as e:
        saw["no such range"] = e.status


READS = {"search": (True, [0, 1]), "tail": (False, str), "summary": True, "requests": (60, 0), "traces": [[True], []], "trace": ["GET /giga/:id", "SELECT giga"],
         "telemetry": ["logs", "requests", "samples"], "no such trace": "trace_not_found", "no such range": 400}


@check("apps.sdk_py_observe", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_observe(ctx):
    """This revision's Python SDK, sync and async, finds the lines an app printed page by page, counts as many, follows new ones, and reads its visits, a request it traced with each step, and what is kept of it."""
    with apps_on(ctx) as apps:
        empty, _ = _needs_store(ctx, apps, "logs/search")
        p, t, word = Printing(ctx, apps, empty), Tracing(ctx, apps, empty), f"giga-{uuid.uuid4().hex[:12]}"
        for n in (1, 2):
            p.say(f"{word}-{n}")
        trace = t.request()
        for n in (1, 2):
            _until(f"a line with {word}-{n}", lambda: apps.call("GET", f"/{p.app['id']}/logs/search?q={word}-{n}")["lines"], STORED_S, 2)
        _until(f"trace {trace}", lambda: [x for x in apps.call("GET", f"/{t.app['id']}/traces")["traces"] if x["id"] == trace and x["spans"] == 2], STORED_S, 1)
        _both(ctx, "apps_sdk_py_observe", lambda pt, _, saw: _reads(pt, p, t, word, trace, saw), READS)
        return p.how


async def _each_vm(pt, app, vms, saw):
    """Each VM keeps a file in its own disk, so that a command finds the one of the VM it says it ran in."""
    from platinum import NotFoundError

    ran = [await do(pt.apps.exec(app, ["sh", "-c", f"echo {vm} | tee /tmp/{vm}"], vm=vm)) for vm in vms]
    saw["exec"] = [(r["vm"], r["stdout"].strip(), r["other_vms"]) for r in ran] == [(vm, vm, 1) for vm in vms]
    saw["logs"] = [(await do(pt.apps.logs(app, vm=vm, lines=5)))["vm"] for vm in vms] == vms
    r = await do(pt.apps.exec(app, ["sh", "-c", "ls /tmp; rm -f /tmp/sbx_*"]))
    saw["any"] = r["vm"] in r["stdout"].split()
    for name, call in (("exec", lambda: pt.apps.exec(app, ["true"], vm="sbx_none")), ("logs", lambda: pt.apps.logs(app, vm="sbx_none"))):
        try:
            await do(call())
        except NotFoundError as e:
            saw[f"{name} of another"] = (e.code, sorted(e.body["vms"]) == vms)


@check("apps.sdk_py_choose_vm", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_choose_vm(ctx):
    """This revision's Python SDK, sync and async, runs a command in each VM of an app with two, and reads the log of each; a VM that is not the app's is refused."""
    with apps_on(ctx) as apps:
        a, vms = _two(ctx, apps)
        _both(ctx, "apps_sdk_py_choose_vm", lambda pt, _, saw: _each_vm(pt, a["id"], vms, saw),
              {"exec": True, "logs": True, "any": True, "exec of another": ("vm_not_found", True), "logs of another": ("vm_not_found", True)})


async def _ports(pt, slug, saw):
    """An app without a source: nothing is deployed, so this needs no VM."""
    from platinum import ValidationError

    async def kept(a, ports):
        now = await do(pt.apps.get(a["id"]))
        return now["ports"] == ports and now["port_urls"] == {n: a["url"].replace(".", f"--{n}.", 1) for n in ports}
    a = await do(pt.apps.create(slug=slug, port=80, ports={"admin": 9000}))
    saw["create"] = await kept(a, {"admin": 9000})
    await do(pt.apps.update(a["id"], ports={"site": 3211}))
    saw["update"] = await kept(a, {"site": 3211})
    try:
        await do(pt.apps.update(a["id"], ports={"site": 80}))
    except ValidationError as e:
        saw["the main port"] = (e.status, e.code)
    await do(pt.apps.update(a["id"], ports=None))
    saw["cleared"] = await kept(a, {})
    await do(pt.apps.delete(a["id"]))


@check("apps.sdk_py_ports", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py_ports(ctx):
    """This revision's Python SDK, sync and async, gives an app another port, on a create and on an edit, and reads its address; the main port is refused, and None takes it off."""
    _both(ctx, "apps_sdk_py_ports", _ports, {"create": True, "update": True, "the main port": (400, "port_refused"), "cleared": True})
