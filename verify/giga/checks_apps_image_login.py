"""An app whose image needs a login, as an organization that was granted Apps uses it."""
import json
import secrets

from checks_apps import _name, apps_on
from core import Fail, check

# .invalid is nobody's by RFC 2606: no login leaves for anywhere.
IMAGE = "registry.invalid/giga/web"


@check("apps.image_login", "lifecycle", kind="correctness", cost="light", serial=True)
def image_login(ctx):
    """An image's user name and password are taken by a create, an edit and a deploy; every answer says the user name and
    that there is a password, none says it. It is kept for another tag, removed when asked, and never moved to another
    repository; a login that cannot be used is refused."""
    word = lambda: f"giga-{secrets.token_hex(12)}"
    used, answers = [], []

    def image(tag="1", repository=IMAGE, **login):
        if login.get("token"):
            used.append(login["token"])
        return {"kind": "image", "image": f"{repository}:{tag}", **login}

    with apps_on(ctx) as apps:
        def ask(method, path, body=None, want=(200, 201, 202)):
            code, b, _ = ctx.req(method, f"/v1/apps{path}", body, retry_503=False)
            answers.append(json.dumps(b))
            if code not in want:
                raise Fail(f"{method} /v1/apps{path.split('/deployments')[0]} -> HTTP {code}")
            return b

        def shows(after, **login):
            source = ask("GET", f"/{a['id']}")["source"]
            got = {k: source.get(k) for k in ("username", "has_token")}
            if got != {"username": login.get("username"), "has_token": login.get("has_token")}:
                raise Fail(f"after {after} the app shows the login {got}")

        a = ask("POST", "", {"slug": _name(ctx), "port": 80, "source": image(username="robot", token=word())})
        apps.made.append(a["id"])
        shows("a create", username="robot", has_token=True)
        if ask("PATCH", f"/{a['id']}", {"source": image(username="other", token=word())}).get("deployment"):
            raise Fail("a new password deployed the app")
        shows("a new login", username="other", has_token=True)
        ask("POST", f"/{a['id']}/deploy", {"source": image("2")})
        shows("a deploy of another tag", username="other", has_token=True)

        refused = 0
        for source in (image(token=word()), image(username="a:b", token=word()), image(username="robot"),
                       image(username="robot", token=word(), repository="Registry.invalid/Giga/Web")):
            ask("PATCH", f"/{a['id']}", {"source": source}, want=(400,))
            refused += 1
        shows("four refused edits", username="other", has_token=True)
        ask("PATCH", f"/{a['id']}", {"source": image("2", repository="other.invalid/giga/web")})
        shows("an edit to another repository")
        ask("PATCH", f"/{a['id']}", {"source": image("2", username="robot", token=word())})
        ask("PATCH", f"/{a['id']}", {"source": image("2", token=None)})
        shows("it was removed")
        ask("PATCH", f"/{a['id']}", {"source": image("2", username="robot", token=word())})
        if ask("PATCH", f"/{a['id']}", {"source": {"kind": "image", "token": None}}).get("deployment"):
            raise Fail("removing the login deployed the app")
        shows("it was removed without naming the image")
        if ask("GET", f"/{a['id']}")["source"]["image"] != f"{IMAGE}:2":
            raise Fail("removing the login changed the image")
        ask("PATCH", f"/{a['id']}", {"source": {"kind": "image", "token": None}}, want=(400,))
        ask("GET", f"/{a['id']}/deployments")
        ask("GET", "")
    said = sum(any(w in text for w in used) for text in answers)
    ctx.metric("apps_image_login_answers_with_password", said)
    ctx.metric("apps_image_login_refused", refused)
    if said:
        raise Fail(f"{said} of {len(answers)} answers say a password")
