"""Offline oracles for apps.sdk_ts_alerts and apps.sdk_py_alerts: the alerts an SDK lists are one of each kind this revision
has (the SDKs' generated AppAlert.kind), so a kind added with its SDKs (memory, #5492) does not fail them, and a kind that
is missing, extra or gone for good does. No API, no SDK run."""
import re
import sys
import tempfile
import unittest
from contextlib import contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import checks_apps_alerts as alerts  # noqa: E402
import checks_apps_alerts_sdk as ts  # noqa: E402
import checks_apps_sdk_py as py  # noqa: E402
from core import Fail  # noqa: E402

FIVE = ["app_down", "cpu", "deploy_failed", "disk", "memory"]
TS_SCHEMA = HERE.parents[1] / "packages/sdk-ts/src/generated/schema.d.ts"


def models(*kinds, enum="Kind", field="Kind"):
    """A generated models.py, as datamodel-codegen writes it, whose AppAlert.kind has these kinds."""
    members = "".join(f"    {k} = '{k}'\n" for k in kinds)
    return (f"from enum import Enum\nfrom pydantic import BaseModel\n\n\nclass {enum}(Enum):\n{members or '    pass\n'}\n\n"
            f"class Other(Enum):\n    gpu = 'gpu'\n\n\nclass AppAlert(BaseModel):\n    kind: {field}\n    on: bool\n")


@contextmanager
def revision(text):
    """alert_kinds reads this models.py instead of the tree's."""
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "models.py"
        if text is not None:
            f.write_text(text)
        with patch.object(alerts, "MODELS", f):
            yield


def saw(kinds):
    """What the TypeScript flow printed on the lane for gate 917d0a922, with the kinds it listed."""
    return {"list": {"kinds": kinds, "changed": 0}, "set": {"on": True, "threshold": 80, "for_minutes": 5, "is_default": False},
            "off": {"on": False, "threshold": 80, "for_minutes": 5, "is_default": False}, "reset": {"as_before": True},
            "no such field": {"status": 400}, "no such alert": {"status": 404}}


def run_ts(listed):
    @contextmanager
    def cli():
        yield Path("/nowhere/cli")

    ctx = SimpleNamespace(t=SimpleNamespace(name="lane", api="https://cp.example", key="k"), run_id="run-abcdef", metric=lambda *_: None)
    with patch.multiple(ts, _cli=cli, apps_on=lambda _: nullcontext(None), _named=lambda *_: None, _sdk=lambda *_: (0, saw(listed), "")):
        try:
            ts.sdk_ts_alerts(ctx)
        except Fail as e:
            return str(e)
    return None


class SdkTsAlerts(unittest.TestCase):
    def test_the_lane_listing_with_memory_passes(self):
        self.assertIsNone(run_ts(FIVE))

    def test_a_kind_of_this_revision_the_api_left_out_fails(self):
        self.assertRegex(run_ts(["app_down", "cpu", "deploy_failed", "disk"]), r'^exit 0, saw .*"disk"\], "changed"')

    def test_a_kind_this_revision_has_not_fails(self):
        self.assertIsNotNone(run_ts(FIVE + ["gpu"]))

    def test_a_kind_added_with_its_sdks_passes(self):
        with revision(models(*FIVE, "gpu", enum="Kind1", field="Kind1")):
            self.assertIsNone(run_ts(sorted(FIVE + ["gpu"])))

    def test_an_alert_gone_for_good_fails(self):
        with revision(models("app_down", "deploy_failed", "cpu", "disk")):
            self.assertIn("no more alerts ['memory']", run_ts(["app_down", "cpu", "deploy_failed", "disk"]))

    def test_no_kinds_to_read_fails_never_skips(self):
        for name, text in (("no file", None), ("not python", "class AppAlert(:\n"), ("no AppAlert", models(*FIVE).replace("AppAlert", "Other2")),
                           ("kind is no enum", models(*FIVE, field="str")), ("empty enum", models())):
            with self.subTest(name), revision(text):
                self.assertRegex(run_ts(FIVE), "not readable|has no AppAlert")


class Revision(unittest.TestCase):
    def test_the_trees_models_have_the_five(self):
        self.assertEqual(alerts.alert_kinds(), FIVE)

    def test_the_typescript_sdk_has_the_same_kinds(self):
        schema = TS_SCHEMA.read_text()
        kind = re.search(r"\n        AppAlert: \{.*?\n            kind: ([^;]+);", schema, re.S)
        self.assertIsNotNone(kind, "no AppAlert.kind in the TypeScript SDK's schema")
        self.assertEqual(sorted(re.findall(r'"([a-z_]+)"', kind[1])), alerts.alert_kinds())


class SdkPyAlerts(unittest.TestCase):
    def test_the_list_it_wants_is_this_revisions(self):
        wants = []
        with patch.object(py, "_both", lambda _ctx, _metric, _flow, want: wants.append(want)):
            py.sdk_py_alerts(SimpleNamespace())
        self.assertEqual(wants[0]["list"], (FIVE, {True}))


if __name__ == "__main__":
    unittest.main()
