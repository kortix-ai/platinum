"""Local tests for checks_runners.runners_apt_proxy_detect's choice of image; they do not replace the live check.

On the lane the target already holds runner templates built from main's recipe, some dated after this
tree's. The check must run on the image this tree's recipe builds (runner_image_2404.json's name), built
from the spec when the target lacks it, and an image without ci_apt_proxy is then a failure, not a skip."""
import json
import urllib.parse
import unittest
from unittest.mock import Mock

import checks_runners as c
from core import Fail

with open(c.RUNNER_SPEC) as f:
    RECIPE = json.load(f)["name"]
# An image from an older recipe: same pattern, another hash, dated after the recipe's own.
OLDER = RECIPE[:-8] + ("0" * 8 if not RECIPE.endswith("0" * 8) else "1" * 8)

URL = f"http://127.0.0.1:{c.APT_PROXY_PORT}/"
PASSING = "\n".join([
    'conf=Acquire::http::Proxy-Auto-Detect "/opt/ci/bin/apt-proxy-detect"; ',
    "dump=1",
    f"up_archive={URL}",
    f"up_security={URL}",
    "up_other=DIRECT",
    "down_archive=DIRECT ms=1004",
])


def fake_ctx(templates, out=PASSING):
    """A target holding `templates` (name -> createdAt, all ready); a from-spec build is ready at once."""
    built = []

    def req(method, path, body=None, **kw):
        if method == "GET" and path == "/v1/templates":
            return 200, [{"name": n, "state": "ready", "createdAt": t} for n, t in templates.items()], 1
        if method == "GET" and path.startswith("/v1/templates?name="):
            name = urllib.parse.unquote(path.split("=", 1)[1])
            return 200, [{"id": "tpl_recipe", "name": n, "state": "ready"} for n in templates if n == name], 1
        if method == "POST" and path == "/v1/templates/from-spec":
            built.append(body["name"])
            return 202, {"id": "tpl_recipe"}, 1
        if method == "GET" and path == "/v1/templates/tpl_recipe":
            return 200, {"state": "ready"}, 1
        raise AssertionError(f"{method} {path}")

    ctx = Mock()
    ctx.req.side_effect = req
    ctx.create.return_value = ("sbx_1", {})
    ctx.exec.return_value = (out, 0, 1)
    return ctx, built


class AptProxyDetectImage(unittest.TestCase):
    def used(self, ctx):
        return ctx.create.call_args.kwargs["template"]

    def test_the_recipes_own_image_over_a_newer_one_from_an_older_recipe(self):
        ctx, built = fake_ctx({RECIPE: "2026-12-01T00:00:00Z", OLDER: "2026-12-05T00:00:00Z"})
        c.runners_apt_proxy_detect(ctx)
        self.assertEqual(self.used(ctx), RECIPE)
        self.assertEqual(built, [])

    def test_a_target_without_the_recipes_image_builds_it_from_the_spec(self):
        ctx, built = fake_ctx({OLDER: "2026-12-05T00:00:00Z"})
        c.runners_apt_proxy_detect(ctx)
        self.assertEqual(built, [RECIPE])
        self.assertEqual(self.used(ctx), RECIPE)

    def test_the_recipes_image_without_ci_apt_proxy_fails_and_never_skips(self):
        ctx, _ = fake_ctx({RECIPE: "2026-12-01T00:00:00Z"}, out="absent\n")
        with self.assertRaises(Fail) as e:
            c.runners_apt_proxy_detect(ctx)
        self.assertIn("no ci_apt_proxy", str(e.exception))

    def test_other_checks_keep_the_newest_image(self):
        ctx, _ = fake_ctx({RECIPE: "2026-12-01T00:00:00Z", OLDER: "2026-12-05T00:00:00Z"})
        self.assertEqual(c._runner_template(ctx), OLDER)


if __name__ == "__main__":
    unittest.main()
