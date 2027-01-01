"""Every check module that creates a browser switches browsers on through browsers_on().

flags.browsers_enabled is global and off by default on the lane; a check that POSTs /v1/browsers without
browsers_on() gets 404 "no such route" whenever no other check happens to hold the flag on. Release gates
afdc5f513 and 88c101b81 (2026-12-07) failed browsers.prefer_hosts exactly so: it created browsers with the
flag off. test_browsers_on_serial.py covers checks that do call browsers_on(); this covers the ones that forget.
"""
import glob
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
CREATE = re.compile(r"""["']POST["']\s*,\s*f?["']/v1/browsers["']""")


def offenders():
    bad = []
    for path in sorted(glob.glob(os.path.join(HERE, "checks_*.py"))):
        src = open(path).read()
        if CREATE.search(src) and "browsers_on" not in src:
            bad.append(os.path.basename(path))
    return bad


class BrowserCreateNeedsBrowsersOn(unittest.TestCase):
    def test_every_browser_creating_module_uses_browsers_on(self):
        self.assertEqual(offenders(), [], "these check modules POST /v1/browsers without browsers_on(ctx): "
                         "wrap the check body in `with browsers_on(ctx):` (and mark it serial=True)")

    def test_the_pattern_sees_a_create(self):
        self.assertTrue(CREATE.search('ctx.req("POST", "/v1/browsers", {"name": "x"})'))
        self.assertTrue(CREATE.search("ctx.req('POST', f'/v1/browsers', body)"))
        self.assertFalse(CREATE.search('ctx.req("POST", f"/v1/browsers/{bid}/resume")'))


if __name__ == "__main__":
    unittest.main()
