"""Local oracle tests for checks_web_dashboard; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_web_dashboard as d
from core import Fail, REGISTRY

PAGE = ('<link rel="stylesheet" href="/_next/static/chunks/a.css" data-precedence="next"/>'
        '<link rel="stylesheet" href="/_next/static/chunks/b.css" data-precedence="next"/>'
        '<link rel="stylesheet" href="/_next/static/chunks/a.css"/>')
# Minified, the way next build writes components/ui/ui.css.
REDESIGN_CSS = ".\\[--alert\\:var\\(--ui-danger\\)\\]{--alert:var(--ui-danger)}.ui-number-step{width:32px}.ui-codetabs-tab{height:40px}"
OLD_CSS = ".frame{border:1px solid}.btn-primary{color:#fff}"


def run(css_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, css_by_path[path], 1.0) if path in css_by_path else (404, {}, "", 1.0)

    with patch.object(d.web, "_fetch", side_effect=fetch), patch.object(d.web, "_behind_sso", return_value=False):
        d._assert_dashboard(ctx, "https://www.platinum.dev")
    return {c.args[0]: c.args[1] for c in ctx.metric.call_args_list}


class DashboardComponents(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.dashboard_components"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_stylesheets_each_once_in_order(self):
        self.assertEqual(d.stylesheets(PAGE), ["/_next/static/chunks/a.css", "/_next/static/chunks/b.css"])

    def test_redesign_passes_across_split_stylesheets(self):
        cut = REDESIGN_CSS.index(".ui-number-step")
        m = run({"a.css": REDESIGN_CSS[:cut], "b.css": REDESIGN_CSS[cut:]})
        self.assertEqual(m["dashboard_stylesheets"], 2)

    def test_unminified_alert_rule_matches_too(self):
        self.assertEqual(d.missing_components(REDESIGN_CSS.replace("--alert:var", "--alert: var")), [])

    def test_pre_redesign_dashboard_fails_naming_each_component(self):
        with self.assertRaises(Fail) as e:
            run({"a.css": OLD_CSS, "b.css": OLD_CSS})
        self.assertIn("Alert, NumberField, CodeTabs", str(e.exception))

    def test_a_stylesheet_that_does_not_load_fails(self):
        with self.assertRaises(Fail) as e:
            run({"a.css": REDESIGN_CSS})
        self.assertIn("do not load", str(e.exception))



ROWS_CSS = ".dx-sgroup-head{display:flex}.dx-meter-track{width:160px}"


class DashboardSettingsRows(unittest.TestCase):
    def test_registered_light_web_check(self):
        c = REGISTRY["web.dashboard_settings_rows"]
        self.assertEqual((c.category, c.cost), ("web", "light"))

    def test_rows_and_meter_present(self):
        self.assertEqual(d.missing_components(ROWS_CSS, d.SETTINGS_ROWS), [])

    def test_old_organization_page_fails(self):
        self.assertEqual(d.missing_components(OLD_CSS, d.SETTINGS_ROWS), ["group head", "usage meter"])


if __name__ == "__main__":
    unittest.main()
