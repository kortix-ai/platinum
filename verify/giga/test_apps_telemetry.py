"""When the checks of kept logs may say there is nothing to check (checks_apps_telemetry.py)."""
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from checks_apps_telemetry import _kept
from core import Fail, Skip

OFF = {"code": "telemetry_off"}
WITH, WITHOUT = ({"paths": {p: {} for p in ps}} for ps in (("/v1/apps/{id}", "/v1/apps/{id}/logs/search"), ("/v1/apps/{id}",)))


class Asks(unittest.TestCase):
    def ask(self, search, me=(200, {"features": {}}), spec=(200, WITH)):
        said = {"/v1/auth/me": me, "/openapi.json": spec}
        return _kept(SimpleNamespace(req=lambda m, path, **kw: (*said.get(path, search), {})), {"id": "app_x"}, "word")

    def test_skips_only_where_it_is_sure(self):
        with self.assertRaisesRegex(Skip, "no store"):
            self.ask((404, OFF))
        with self.assertRaisesRegex(Skip, "from before"):
            self.ask((404, {"error": "not found"}), spec=(200, WITHOUT))

    def test_any_other_404_fails(self):
        for search, more in (
            ((404, {"error": "not found"}), {}),                                             # the route is there
            ((404, None), {"spec": (503, None)}),                                            # nobody can tell
            ((404, {"error": "not found"}), {"spec": (200, {"paths": {}})}),                 # a description of nothing
            ((404, OFF), {"me": (200, {"features": {"appsTelemetry": True}})}),              # it says both
            ((404, OFF), {"me": (500, "oops")}),
        ):
            with self.subTest(search=search, more=more), self.assertRaises(Fail):
                self.ask(search, **more)

    def test_a_store_that_is_away_is_asked_again(self):
        self.assertEqual(self.ask((503, None)), [])
        self.assertEqual(self.ask((200, {"lines": [1]})), [1])


if __name__ == "__main__":
    unittest.main()
