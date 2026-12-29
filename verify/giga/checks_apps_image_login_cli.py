"""The login of an app's image, as `pt app` gives it. Beside checks_apps_image_login.py, which has the API's rules."""
import secrets

from checks_apps import _name, _named, _pt, apps_on
from checks_apps_image_login import IMAGE
from checks_cli_volume_labels import _cli
from core import Fail, check


@check("apps.cli_image_login", "lifecycle", kind="correctness", cost="light", serial=True)
def cli_image_login(ctx):
    """pt app create and deploy give an image's login, the password from the environment or a flag; a deploy that names
    none keeps it, a user name of another is refused, pt app set removes it, and nothing pt prints says a password. No image is pulled."""
    slug, first, second = _name(ctx), *(f"giga-{secrets.token_hex(12)}" for _ in range(2))
    said = ""
    with _cli() as cli, apps_on(ctx) as apps:
        def pt(want, *args, **env):
            nonlocal said
            code, out = _pt(ctx, cli, *args, **env)
            said += out
            if code != want:
                raise Fail(f"pt app {args[0]} exited {code}, want {want}")

        def shows(after, user, stored=True):
            source = apps.call("GET", f"/{a['id']}")["source"]
            if (source.get("username"), bool(source.get("has_token"))) != (user, stored):
                raise Fail(f"after {after} the app signs in as {source.get('username')!r}, password stored: {source.get('has_token')}; want {user!r}, {stored}")

        pt(0, "create", slug, "--image", f"{IMAGE}:1", "--image-user", "robot", "--port", "80", PT_APP_IMAGE_TOKEN=first)
        a = _named(apps, slug)
        shows("a create", "robot")
        pt(0, "deploy", a["id"], "--image", f"{IMAGE}:2", PT_APP_IMAGE_TOKEN=second)
        shows("a deploy without a login", "robot")
        pt(1, "deploy", a["id"], "--image", f"{IMAGE}:2", "--image-user", "eve")
        shows("a refused deploy", "robot")
        pt(0, "deploy", a["id"], "--image", f"{IMAGE}:2", "--image-user", "other", "--image-token", second)
        shows("a deploy with a new login", "other")
        pt(0, "set", a["id"], "--clear-image-login")
        shows("--clear-image-login", None, False)
        pt(1, "set", a["id"], "--clear-image-login")
        ctx.metric("apps_cli_image_login_steps", 6)
    if first in said or second in said:
        raise Fail("pt printed a password")
