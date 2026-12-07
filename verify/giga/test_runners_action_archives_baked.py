"""Local tests for checks_runners.runners_action_archives_baked's choice of image; they do not replace the
live check. On a shared target the newest runner template can come from another branch's recipe, whose
run-job.sh this tree's probes were not written for: the check runs on this tree's recipe image
(runner_image_2404.json's name), built from the spec when the target lacks it."""
import unittest

import checks_runners as c
from test_runners_cache_probe_skip import OLDER, RECIPE, fake_ctx


def answers(cmd, **kw):
    if cmd == c.ARCHIVE_PROBE:
        return "archives=12 bad=[]\n", 0, 1
    if cmd == c.REFUSED_PROBE:
        return "run-job: no runner cache at http://127.0.0.1:1/; actions/cache goes to GitHub\nms=9\n", 0, 1
    return "", 0, 1


class ActionArchivesImage(unittest.TestCase):
    def ctx(self, templates):
        ctx, built = fake_ctx(templates)
        ctx.exec.side_effect = lambda sid, cmd, **kw: answers(cmd, **kw)
        return ctx, built

    def used(self, ctx):
        return ctx.create.call_args.kwargs["template"]

    def test_the_recipes_own_image_over_a_newer_one_from_another_recipe(self):
        ctx, built = self.ctx({RECIPE: "2026-12-01T00:00:00Z", OLDER: "2026-12-05T00:00:00Z"})
        c.runners_action_archives_baked(ctx)
        self.assertEqual(self.used(ctx), RECIPE)
        self.assertEqual(built, [])

    def test_builds_the_recipes_image_when_the_target_has_only_others(self):
        ctx, built = self.ctx({OLDER: "2026-12-05T00:00:00Z"})
        c.runners_action_archives_baked(ctx)
        self.assertEqual(built, [RECIPE])
        self.assertEqual(self.used(ctx), RECIPE)


if __name__ == "__main__":
    unittest.main()
