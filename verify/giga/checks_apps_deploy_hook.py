"""An app's deploy hook: a secret address, and one POST to it, with no key of ours, deploys the app."""
import urllib.error
import urllib.request

from checks_apps import IMAGE, _until, apps_on
from core import Fail, check


def _post(url, bearer=None):
    """The status alone, sent as another tool would: no body, and the hook's key in the address or as a bearer."""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="POST", data=b"", headers={"authorization": f"Bearer {bearer}"} if bearer else {}), timeout=20) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


@check("apps.deploy_hook", "lifecycle", kind="correctness", cost="light", serial=True)
def deploy_hook(ctx):
    """One POST to an app's deploy hook, with its key in the address or in a header, starts a release; the app says that it has a hook and not its address; a wrong key, a full API key of the app's own organization, the address of a hook that was replaced and one that was removed deploy nothing."""
    with apps_on(ctx) as apps:
        a = apps.create({"kind": "image", "image": IMAGE})
        apps.live(a["id"], a["deployment"]["id"])
        at = lambda hook: ctx.t.api.rstrip("/") + hook["path"]
        old = apps.call("POST", f"/{a['id']}/deploy-hook")
        hook = apps.call("POST", f"/{a['id']}/deploy-hook")
        shown = apps.call("GET", f"/{a['id']}")
        if shown.get("deploy_hook") != {"created_at": hook["created_at"]} or hook["path"].split("key=")[1] in str(shown):
            raise Fail(f"the app shows its hook as {str(shown.get('deploy_hook'))[:80]}, want only when it was made")
        code = _post(at(hook))
        if code != 202:
            raise Fail(f"a POST to the hook answered HTTP {code}, want 202")
        new = _until("the release of the hook", lambda: next((d for d in apps.call("GET", f"/{a['id']}/deployments") if d["seq"] == 2), None), 30)
        apps.live(a["id"], new["id"])
        if new["trigger"] != "hook":
            raise Fail(f"release 2 says it was started by {new['trigger']!r}, want 'hook'")
        bare, key = at(hook).split("?key=")
        refused = {"an API key": _post(bare, ctx.t.key), "an API key over the address's": _post(at(hook), ctx.t.key)}
        code = _post(bare, key)
        if code != 202:
            raise Fail(f"a POST with the hook's key in a header answered HTTP {code}, want 202")
        apps.call("DELETE", f"/{a['id']}/deploy-hook")
        refused |= {"replaced": _post(at(old)), "removed": _post(at(hook)), "wrong key": _post(at(hook)[:-4] + "0000")}
        releases = len(apps.call("GET", f"/{a['id']}/deployments"))
        ctx.metric("apps_deploy_hook_refused", sum(c == 404 for c in refused.values()))
        if set(refused.values()) != {404} or releases != 3:
            raise Fail(f"hooks that are none: {refused}, want 404 for each; the app has {releases} releases, want 3")
