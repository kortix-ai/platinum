"""Apps as a user of the Python SDK works with them. Beside checks_apps.py, whose rules hold here too."""
import asyncio
import inspect
import os
import sys

from checks_apps import IMAGE, _name, _named, apps_on
from core import Fail, check

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))
WORDS = ["node", "", " a  b ", "it's", "$HOME `id`", "two\nlines", "-x", "é"]


async def _flow(pt, image, slug, saw):
    """One user's way through client.apps, on the sync client or the async one. What each step saw goes into ``saw``."""
    from platinum import NotFoundError, ValidationError

    async def do(call):
        return await call if inspect.isawaitable(call) else call
    a = await do(pt.apps.create(slug=slug, port=80, source={"kind": "image", "image": image}, runtime_env={"MODE": "a", "KEY": {"value": "s", "secret": True}}, wait_for_live=True))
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


WANT = {"create": "live", "no release for access and replicas": (True, "password", 2), "start_cmd word for word": True, "refused by the API": 400,
        "merge": ("live", None, {"KEY": {"secret": True}, "ADDED": {"secret": False, "value": "1"}}), "the release": (True, True, True),
        "rollback": ("live", "rollback"), "deleted": 404}


@check("apps.sdk_py", "lifecycle", kind="correctness", cost="light", serial=True)
def sdk_py(ctx):
    """This revision's Python SDK, sync and async: it makes an app and waits until it is live, sets access and the number of
    VMs without a release, gives it a start command word for word, merges variables, rolls back and deletes it."""
    from platinum import AsyncPlatinum, Platinum, PlatinumError

    async def on_async(slug, saw):
        async with AsyncPlatinum(token=ctx.t.key, api_url=ctx.t.api) as pt:
            await _flow(pt, IMAGE, slug, saw)

    def on_sync(slug, saw):
        with Platinum(token=ctx.t.key, api_url=ctx.t.api) as pt:
            asyncio.run(_flow(pt, IMAGE, slug, saw))

    with apps_on(ctx) as apps:
        for client, run in (("sync", on_sync), ("async", lambda slug, saw: asyncio.run(on_async(slug, saw)))):
            slug, saw, said = _name(ctx), {}, ""
            try:
                run(slug, saw)
            except (PlatinumError, AttributeError, TypeError, KeyError) as e:
                said = f"; stopped at {type(e).__name__}: {str(e)[:200]}"
            finally:
                _named(apps, slug)  # still there only if the flow stopped half way
            ctx.metric(f"apps_sdk_py_{client}_steps", sum(saw.get(k) == v for k, v in WANT.items()))
            if said or saw != WANT:
                raise Fail(f"{client}: {({k: v for k, v in saw.items() if v != WANT[k]})}, not seen: {[k for k in WANT if k not in saw]}{said}")
