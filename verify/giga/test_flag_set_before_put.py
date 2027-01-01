"""The flag-toggling platform checks mark the flag as theirs to put back BEFORE they PUT it: a PUT that lands and then
answers an error (a timeout, a 5xx after the write) must still be undone in the check's finally."""
import os
import re
import unittest

HERE = os.path.dirname(__file__)
CHECKS = {
    "checks_restore_attach.py": r"_set_flag\(ctx, admin, True\)",
    "checks_l2_bind_group.py": r"_put\(ctx, admin, True\)",
}


class FlagSetBeforePut(unittest.TestCase):
    def test_flag_set_precedes_the_put(self):
        for name, put in CHECKS.items():
            with open(os.path.join(HERE, name)) as f:
                src = f.read()
            mark = src.find("flag_set = True")
            call = re.search(put, src)
            self.assertGreater(mark, 0, name)
            self.assertIsNotNone(call, name)
            self.assertLess(mark, call.start(), f"{name}: flag_set is set after the PUT, so a PUT that lands and errors is never put back")


if __name__ == "__main__":
    unittest.main()
