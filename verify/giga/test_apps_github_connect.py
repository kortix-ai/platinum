"""apps.github_connect where sign-ups are closed: the target's key, which has no user, must be refused an install."""
import sys
import unittest
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_apps_github_connect as connect
from core import Fail, Skip

REFUSED = [400, {"error": "connect GitHub from the dashboard, signed in as yourself", "code": "user_required"}]


def run(seen, closed=True, user=None):
    notes = []
    me = (200, {"userId": user, "orgId": "org_x", "apiKeyId": "key_x"}, {})
    ctx = SimpleNamespace(t=SimpleNamespace(name="lane"), note=notes.append, metrics={},
                          req=lambda method, path, **kw: me if (method, path) == ("GET", "/v1/auth/me") else (599, None, {}))
    with mock.patch.object(connect, "_signups_closed", lambda ctx: closed), \
            mock.patch.object(connect, "refuse_production", lambda ctx: None), \
            mock.patch.object(connect, "apps_on", lambda ctx: nullcontext()), \
            mock.patch.object(connect, "with_copy", lambda ctx, standin, body, **given: seen):
        connect.github_connect(ctx)
    return notes


class SignupsClosed(unittest.TestCase):
    def test_a_key_refused_the_install_passes_and_says_what_was_not_checked(self):
        notes = run({"app": True, "key_install": REFUSED})
        self.assertRegex(notes[0], r"^sign-ups are closed on lane, so no person was made here: .*400 user_required.*not checked$")

    def test_a_key_given_an_install_fails(self):
        with self.assertRaisesRegex(Fail, "want 400 user_required"):
            run({"app": True, "key_install": [200, {"url": "https://github.com/apps/x/installations/new?state=s"}]})
        with self.assertRaises(Fail):
            run({"app": True, "key_install": [400, {"code": "github_app_unconfigured"}]})

    def test_a_key_with_a_user_skips_as_before(self):
        with self.assertRaisesRegex(Skip, "key has one"):
            run({"app": True, "key_install": [200, {"url": "https://github.com/apps/x/installations/new?state=s"}]}, user="usr_x")

    def test_a_target_with_its_own_app_still_skips(self):
        with self.assertRaisesRegex(Skip, "GitHub App of its own"):
            run({"app": False, "key_install": REFUSED})

    def test_the_copy_is_asked_with_the_key_alone(self):
        asked = []

        def call(method, path, body=None):
            asked.append((method, path))
            return (200, {"connections": [], "github_app": {"slug": "tok"}}) if path == "/v1/apps/connections" else tuple(REFUSED)
        seen = {}
        exec(connect.KEY_ONLY, {"call": call, "token": "tok", "seen": seen})
        self.assertEqual(seen, {"app": True, "key_install": REFUSED})
        self.assertEqual(asked, [("GET", "/v1/apps/connections"), ("GET", "/v1/apps/github/install")])


if __name__ == "__main__":
    unittest.main()
