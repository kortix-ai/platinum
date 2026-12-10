"""Every check that switches browsers on through browsers_on() is serial.

browsers_on() turns the GLOBAL flags.browsers_enabled on for its check when it finds browsers off, and back off in
its finally. Two such checks side by side in a parallel pass race: one turns the flag off under the other, whose next
POST /v1/browsers answers 404 "no such route". Release gate 3e97e8ac7 (2026-12-07 17:39) failed
browsers.captcha_contract exactly so: light, not serial, it ran beside another browser check in the light pass.
"""
import ast
import glob
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def _check_decorator(fn):
    for d in fn.decorator_list:
        if isinstance(d, ast.Call) and getattr(d.func, "id", None) == "check":
            return d
    return None


def _serial(dec):
    return any(k.arg == "serial" and isinstance(k.value, ast.Constant) and k.value.value is True for k in dec.keywords)


def _calls_browsers_on(fn):
    return any(isinstance(n, ast.Call) and getattr(n.func, "id", None) == "browsers_on" for n in ast.walk(fn))


def offenders():
    bad = []
    for path in sorted(glob.glob(os.path.join(HERE, "checks_*.py"))):
        tree = ast.parse(open(path).read(), filename=path)
        for fn in ast.walk(tree):
            if not isinstance(fn, ast.FunctionDef):
                continue
            dec = _check_decorator(fn)
            if dec is None or not _calls_browsers_on(fn) or _serial(dec):
                continue
            cid = dec.args[0].value if dec.args and isinstance(dec.args[0], ast.Constant) else fn.name
            bad.append(f"{os.path.basename(path)}::{cid}")
    return bad


class BrowsersOnIsSerial(unittest.TestCase):
    def test_every_check_using_browsers_on_is_serial(self):
        self.assertEqual(offenders(), [], "checks that call browsers_on() must be @check(..., serial=True)")

    def test_the_scan_sees_checks_using_browsers_on(self):
        # A scan that finds nothing proves nothing: the browser suite has dozens of such checks.
        n = 0
        for path in glob.glob(os.path.join(HERE, "checks_*.py")):
            tree = ast.parse(open(path).read())
            n += sum(1 for fn in ast.walk(tree) if isinstance(fn, ast.FunctionDef)
                     and _check_decorator(fn) is not None and _calls_browsers_on(fn))
        self.assertGreater(n, 10)


if __name__ == "__main__":
    unittest.main()
