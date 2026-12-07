"""Local tests for checks_runners.runners_cache_probe_skip's choice of image; they do not replace the live check.

On the lane the target already holds runner templates built from main's recipe, some dated after this
tree's. The check must run on the image this tree's recipe builds (runner_image_2404.json's name), built
from the spec when the target lacks it: an older image's run-job.sh does not take CI_RUNNER_CACHE on stdin."""
import json
import urllib.parse
import unittest
from unittest.mock import Mock

import checks_runners as c

with open(c.RUNNER_SPEC) as f:
    RECIPE = json.load(f)["name"]
# An image from an older recipe: same pattern, another hash, dated after the recipe's own.
OLDER = RECIPE[:-8] + ("0" * 8 if not RECIPE.endswith("0" * 8) else "1" * 8)

SKIPPED = "run-job: CI_RUNNER_CACHE=0: no runner cache probe; actions/cache goes to GitHub\nms=3\n"


def fake_ctx(templates):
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
    ctx.exec.return_value = (SKIPPED, 0, 1)
    return ctx, built


class CacheProbeSkipImage(unittest.TestCase):
    def used(self, ctx):
        return ctx.create.call_args.kwargs["template"]

    def test_the_recipes_own_image_over_a_newer_one_from_an_older_recipe(self):
        ctx, built = fake_ctx({RECIPE: "2026-12-01T00:00:00Z", OLDER: "2026-12-05T00:00:00Z"})
        c.runners_cache_probe_skip(ctx)
        self.assertEqual(self.used(ctx), RECIPE)
        self.assertEqual(built, [])

    def test_builds_the_recipes_image_when_the_target_has_only_older_ones(self):
        ctx, built = fake_ctx({OLDER: "2026-12-05T00:00:00Z"})
        c.runners_cache_probe_skip(ctx)
        self.assertEqual(built, [RECIPE])
        self.assertEqual(self.used(ctx), RECIPE)


if __name__ == "__main__":
    unittest.main()
