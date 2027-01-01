"""Load must not count failed commands or absent RAM dirtying as verified work."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import aggressors as ag
from core import Skip


class AggressorOracleTests(unittest.TestCase):
    def test_create_storm_does_not_accept_correct_stdout_with_failed_exit(self):
        c = SimpleNamespace()
        driver = ag.CreateStorm(None, [c])
        driver.size = lambda *_: 1
        with patch.object(ag, "mk", return_value=("sbx_fixture", 201, None)), \
             patch.object(ag, "rm", return_value=204), \
             patch.object(ag, "run", return_value=(200, 7, "up\n")):
            result = driver.round()
        self.assertEqual(result["ok"], 0)
        self.assertEqual(result["errors"], 1)

    def test_stop_storm_requires_dirty_memory_before_claiming_a_storm(self):
        c = SimpleNamespace(t=SimpleNamespace(meta={}, shape=(1, 1024, 10)))
        driver = ag.StopStorm(None, [c])
        driver.boxes = [(c, "sbx_fixture")]
        stop = unittest.mock.Mock(return_value=("sbx_fixture", 1, 200, {}))
        driver.st = SimpleNamespace(stop_box=stop,
                                    start_box=lambda *_: {"ok": True, "code": 200})
        with patch.object(ag, "run", return_value=(200, 1, "")):
            with self.assertRaises(Skip):
                driver.round()
        stop.assert_not_called()


if __name__ == "__main__":
    unittest.main()
