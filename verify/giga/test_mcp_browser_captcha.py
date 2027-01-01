"""The gate must report script failures without accepting an absent widget or logging page data."""
import unittest
from unittest.mock import Mock, patch

import checks_mcp_browser_captcha as check


class WidgetDiagnostics(unittest.TestCase):
    def test_missing_widget_reports_only_last_script_state(self):
        for title, state in (("giga captcha", "pending"), ("giga captcha loaded", "loaded"),
                             ("giga captcha error", "error"), ("private title", "unknown")):
            with self.subTest(state=state):
                m = Mock()
                m.call.side_effect = [
                    {"structuredContent": {"title": t, "url": "private URL", "challenges": []}}
                    for t in ("giga captcha", title)
                ]
                with patch.object(check, "clock", side_effect=[0, 1, 31]), patch.object(check.time, "sleep"):
                    with self.assertRaises(check.Fail) as failure:
                        check._detect_turnstile(m, "private browser")
                self.assertIn(f"script={state}", str(failure.exception))
                self.assertNotIn("private", str(failure.exception))
