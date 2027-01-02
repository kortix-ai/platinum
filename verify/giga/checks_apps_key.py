"""An API key bound to one app: made for it, held to it, and over when it is deleted."""
import contextlib

from checks_apps import IMAGE, _name, _until, apps_on
from core import Fail, check


@contextlib.contextmanager
def app_key(ctx, scope):
    """A key with this one scope: what it was answered with, and a way to ask with it. Revoked at the end."""
    code, b, _ = ctx.req("POST", "/v1/auth/api-keys", {"name": f"giga-tmp-app-{ctx.run_id}"[:120], "scopes": [scope]}, retry_503=False)
    if code not in (200, 201) or not isinstance(b, dict) or not b.get("token"):
        raise Fail(f"a key with {scope} -> HTTP {code}: {str((b or {}).get('error'))[:200]}")

    def ask(method, path, body=None):
        return ctx.req(method, path, body, retry_503=False, headers={"Authorization": f"Bearer {b['token']}"})[:2]
    try:
        yield b, ask
    finally:
        ctx.req("DELETE", f"/v1/auth/api-keys/{b['id']}", retry_503=False)


@check("apps.key_for_one_app", "lifecycle", kind="correctness", cost="light", serial=True)
def key_for_one_app(ctx):
    """A key made for one app edits that app, deploys it until it is live and runs a command in it, and is refused the org's other app, its sandboxes, its secrets and a key of its own. One that only reads sees no value of a variable. Both are over once the app is deleted."""
    with apps_on(ctx) as apps:
        mine, other = (apps.call("POST", "", {"slug": _name(ctx), "port": 80, "runtime_env": {"MODE": {"value": "giga-value"}}}) for _ in range(2))
        apps.made += [mine["id"], other["id"]]
        with app_key(ctx, f"app:{mine['slug']}") as (key, ask), app_key(ctx, f"app:{mine['id']}:read") as (_, look):
            if key["scopes"] != [f"app:{mine['id']}"]:
                raise Fail(f"the key names {key['scopes']}, not its app by id")
            for what, by in (("the key", ask), ("the key that reads", look)):
                code, listed = by("GET", "/v1/apps")
                if code != 200 or [a["id"] for a in listed] != [mine["id"]]:
                    raise Fail(f"{what} lists HTTP {code}: {str(listed)[:200]}, not its app alone")
            code, seen = look("GET", f"/v1/apps/{mine['id']}")
            if code != 200 or "MODE" not in str(seen) or "giga-value" in str(seen):
                raise Fail(f"the key that reads sees HTTP {code}, and the variables {str((seen or {}).get('runtime_env'))[:200]}")
            code, b = ask("PATCH", f"/v1/apps/{mine['id']}", {"name": "by its key"})
            if code != 200 or apps.call("GET", f"/{mine['id']}")["name"] != "by its key":
                raise Fail(f"the key's edit of its app -> HTTP {code}: {str(b)[:200]}")
            image = {"source": {"kind": "image", "image": IMAGE}}
            code, b = ask("POST", f"/v1/apps/{mine['id']}/deploy", image)
            if code not in (200, 201, 202) or not any(d["id"] == b["deployment"]["id"] for d in apps.call("GET", f"/{mine['id']}/deployments")):
                raise Fail(f"the key's deploy of its app -> HTTP {code}: {str(b)[:200]}")
            apps.live(mine["id"], b["deployment"]["id"])
            _until("the app that the key deployed to answer", lambda: apps.visit(mine)[0] == 200, 30)
            code, b = ask("POST", f"/v1/apps/{mine['id']}/exec", {"cmd": ["sh", "-c", "echo $MODE"]})
            if code != 200 or "giga-value" not in str(b):
                raise Fail(f"a command that the key runs in its app -> HTTP {code}: {str(b)[:200]}")

            refused = 0
            for by, method, path, body in (
                (ask, "GET", f"/v1/apps/{other['id']}", None), (ask, "PATCH", f"/v1/apps/{other['id']}", {"name": "not its own"}),
                (ask, "POST", f"/v1/apps/{other['id']}/deploy", image), (ask, "DELETE", f"/v1/apps/{mine['id']}", None),
                (ask, "POST", "/v1/apps", {"slug": f"{mine['slug']}-x", "port": 80}), (ask, "GET", "/v1/sandboxes", None),
                (ask, "GET", "/v1/secrets", None), (ask, "GET", "/v1/volumes", None), (ask, "GET", "/v1/auth/api-keys", None),
                (ask, "POST", "/v1/auth/api-keys", {"name": "giga-tmp-from-a-key", "scopes": [f"app:{mine['id']}"]}),
                (look, "PATCH", f"/v1/apps/{mine['id']}", {"name": "by the reader"}), (look, "POST", f"/v1/apps/{mine['id']}/deploy", image),
                (look, "POST", f"/v1/apps/{mine['id']}/exec", {"cmd": ["true"]}),
            ):
                code, b = by(method, path, body)
                if code != 403:
                    raise Fail(f"{'the key' if by is ask else 'the key that reads'}: {method} {path} -> HTTP {code}, want 403: {str(b)[:200]}")
                refused += 1
            ctx.metric("apps_key_refused", refused)

            apps.call("DELETE", f"/{mine['id']}", ok=(200, 202, 204))
            for by in (ask, look):
                _until("a key to end with its app", lambda: by("GET", "/v1/apps")[0] == 401, 30)
