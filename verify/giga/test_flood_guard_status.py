"""network.flood_guard_status: every ready host's heartbeat carries metadata.floodGuard, and the block
is consistent (checks_network.flood_guard_status, host-agent floodguard.go floodStatus)."""
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_network as net
from core import Fail, Skip

OFF = {"on": False, "pinned": 0, "logOnly": 0, "overPackets": 0, "droppedPackets": 0}
DROP = {"on": True, "mode": "drop", "pinned": 2, "logOnly": 0, "overPackets": 900, "droppedPackets": 900}


def host(hid, fg, state="ready"):
    md = {} if fg is None else {"floodGuard": fg}
    return {"id": hid, "state": state, "metadata": md}


class Ctx:
    def __init__(self):
        self.metrics, self.t = {}, SimpleNamespace(meta={})

    def metric(self, k, v):
        self.metrics[k] = v


def run(hosts):
    ctx = Ctx()
    with mock.patch("checks_load_cp.admin_req", return_value=hosts):
        net.flood_guard_status(ctx)
    return ctx


class FloodGuardProblem(unittest.TestCase):
    def test_off_and_on_are_fine(self):
        self.assertIsNone(net._flood_guard_problem(OFF))
        self.assertIsNone(net._flood_guard_problem(DROP))
        self.assertIsNone(net._flood_guard_problem({"on": True, "mode": "counter", "overPackets": 5, "droppedPackets": 0}))
        self.assertIsNone(net._flood_guard_problem({"on": True, "mode": "drop", "pinned": 0, "logOnly": 3,
                                                    "reason": "PT_L2_ISOLATION is not enforce"}))

    def test_missing_block_is_a_problem(self):
        self.assertIn("no floodGuard", net._flood_guard_problem(None))
        self.assertIn("no floodGuard", net._flood_guard_problem({"mode": "drop"}))

    def test_inconsistent_blocks(self):
        self.assertIn("pending removal", net._flood_guard_problem(dict(OFF, removePending=True)))
        self.assertIn("yet it reports", net._flood_guard_problem(dict(OFF, overPackets=3)))
        self.assertIn("mode", net._flood_guard_problem({"on": True, "mode": "shape"}))
        self.assertIn("dropped 5 > over 1", net._flood_guard_problem(dict(DROP, overPackets=1, droppedPackets=5)))
        self.assertIn("counter mode dropped", net._flood_guard_problem({"on": True, "mode": "counter", "overPackets": 9, "droppedPackets": 9}))
        self.assertIn("no reason", net._flood_guard_problem({"on": True, "mode": "drop", "pinned": 0, "logOnly": 2}))


class FloodGuardCheck(unittest.TestCase):
    def test_every_ready_host_reports(self):
        ctx = run([host("h1", OFF), host("h2", DROP), host("h3", None, state="lost")])
        self.assertEqual(ctx.metrics, {"flood_guard_hosts_ready": 2, "flood_guard_hosts_on": 1})

    def test_a_ready_host_without_the_block_fails(self):
        with self.assertRaises(Fail) as e:
            run([host("h1", OFF), host("h2", None)])
        self.assertIn("h2: no floodGuard", str(e.exception))

    def test_no_credential_or_no_host_skips(self):
        with self.assertRaises(Skip):
            run(None)
        with self.assertRaises(Skip):
            run([host("h1", None, state="draining")])

    def test_an_error_body_fails(self):
        with self.assertRaises(Fail):
            run({"error": "HTTP Error 401"})


if __name__ == "__main__":
    unittest.main()
