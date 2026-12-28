"""Apps as a user of the Python SDK works with them. Beside checks_apps.py, whose rules hold here too."""
import asyncio
import inspect
import os
import sys

from checks_apps import IMAGE, _name, _named, apps_on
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
    """This revision's Python SDK, sync and async, lists an app's alerts, changes one a field at a time, turns it off and puts
    it back to its default, and is told about a field or an alert that is not there."""
    _both(ctx, "apps_sdk_py_alerts", _alerts, {"list": (["app_down", "cpu", "deploy_failed", "disk"], {True}), "set": (True, 80, 5, False), "off, and the rest kept": ("off", (False, 80, 5, False)),
                                               "reset": True, "a threshold where there is none": 400, "no such alert": 404})
