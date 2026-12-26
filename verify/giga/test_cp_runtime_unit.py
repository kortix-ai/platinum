"""cp.jsc_code_aging judges the live process against the unit's JSC options. The pre-prod gate runs it from a tree that
carries verify/giga alone, so the check keeps a copy of the options (UNIT_JSC_OPTIONS). These tests keep the copy equal
to the unit and prove the check no longer needs the unit file (the 427c309d2 gate failed with FileNotFoundError)."""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_cp_runtime as cr


class UnitCopy(unittest.TestCase):
    def test_the_copy_equals_the_unit(self):
        with open(cr.UNIT) as f:
            self.assertEqual(cr._parse_unit(f.read()), cr.UNIT_JSC_OPTIONS)

    def test_the_copy_is_not_empty(self):
        self.assertTrue(cr.UNIT_JSC_OPTIONS)
        self.assertTrue(all(k.startswith("BUN_JSC_") for k in cr.UNIT_JSC_OPTIONS))


class WithoutTheUnit(unittest.TestCase):
    def test_a_tree_without_the_unit_uses_the_copy(self):
        with patch.object(cr, "UNIT", os.path.join(os.path.dirname(cr.UNIT), "does-not-exist.service")):
            self.assertEqual(cr._unit_options(), cr.UNIT_JSC_OPTIONS)

    def test_a_tree_with_the_unit_reads_it(self):
        with open(cr.UNIT) as f:
            self.assertEqual(cr._unit_options(), cr._parse_unit(f.read()))


if __name__ == "__main__":
    unittest.main()
