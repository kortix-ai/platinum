"""Local tests for checks_browsers' memory-pressure check; they do not replace the live check."""
import json
import struct
import unittest

import checks_browsers as c
from core import REGISTRY

PROCS = "server 15 0\nbrowser 239 0\nrenderer 442 300\nrenderer 445 300\n"
LOG = [(1.0, "alive"), (5.0, "crashed"), (6.0, "alive")]


def guard(line):
    return f"148927 pt-guard: the box is short of memory (stalled 48% for 10s); {line}\n---\n---\n"


class MemoryPressure(unittest.TestCase):
    def setUp(self):
        self.before = c._mem_procs(PROCS)

    def verdict(self, look, after=PROCS, log=LOG):
        acts, kills, _ = c._mem_look(look)
        return c._mem_verdict(self.before, c._mem_procs(after), {442, 445, 701}, acts, kills, log)

    def test_is_a_serial_heavy_correctness_check(self):
        spec = REGISTRY["browsers.memory_pressure"]
        self.assertTrue(spec.serial)
        self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"))

    def test_marks(self):
        self.assertIsNone(c._mem_marks_problem(self.before))
        self.assertIn("renderer", c._mem_marks_problem(c._mem_procs(PROCS.replace("445 300", "445 0"))))
        self.assertIn("one server", c._mem_marks_problem(c._mem_procs(PROCS.replace("server 15 0\n", ""))))

    def test_a_tab_killed_by_the_guard_passes(self):
        self.assertIsNone(self.verdict(guard("stopped chromium (pid 701, 0.2 GB), a part of chromium (pid 239) ...")))

    def test_a_tab_killed_by_the_kernel_passes_and_pressure_is_read(self):
        look = "---\n[  9.1] Killed process 701 (chromium) total-vm:1kB\n---\nsome avg10=70.00 avg60=1 avg300=0 total=1\nfull avg10=48.20 avg60=1 avg300=0 total=1\n"
        self.assertIsNone(self.verdict(look))
        self.assertEqual(c._mem_look(look)[2], 48.2)

    def test_the_browser_or_server_picked_fails(self):
        self.assertIn("browser process", self.verdict(guard("slowed chromium (pid 239), which holds 1.2 GB")))
        self.assertIn("server", self.verdict(guard("stopped node (pid 15, 0.1 GB) so the box stays usable.")))

    def test_a_kill_that_is_not_a_renderer_fails(self):
        self.assertIn("not only renderers", self.verdict(guard("stopped chromium (pid 900, 0.2 GB), which ...")))

    def test_nothing_killed_or_connection_lost_or_restart_fails(self):
        self.assertEqual(self.verdict("---\n---\n"), "nothing was killed")
        self.assertEqual(self.verdict(guard("stopped chromium (pid 701, 0.2 GB)"), log=LOG + [(7.0, "closed")]),
                         "the CDP connection closed")
        self.assertIn("changed", self.verdict(guard("stopped chromium (pid 701, 0.2 GB)"),
                                              after=PROCS.replace("browser 239", "browser 240")))

    def test_a_second_kill_after_the_pressure_ended_fails(self):
        two = guard("stopped chromium (pid 701, 1.2 GB), a part of chromium (pid 239) ...").replace(
            "---\n---\n", "1 pt-guard: ...; stopped chromium (pid 445, 0.1 GB), a part of chromium (pid 239) ...\n---\n---\n")
        self.assertIn("2 processes were killed", self.verdict(two))
        same = guard("stopped chromium (pid 701, 0.2 GB)").replace("---\n---\n", "---\nKilled process 701 (chromium)\n---\n")
        self.assertIsNone(self.verdict(same))

    def test_no_answer_after_the_crash_fails(self):
        self.assertIn("did not answer", self.verdict(guard("stopped chromium (pid 701, 0.2 GB)"), log=LOG[:2]))


class FakeSock:
    def __init__(self, chunks):
        self.chunks, self.sent = list(chunks), b""

    def settimeout(self, _):
        pass

    def sendall(self, b):
        self.sent += b

    def recv(self, _):
        return self.chunks.pop(0) if self.chunks else b""


def frame(obj):
    body = json.dumps(obj).encode()
    return (bytes([0x81, len(body)]) if len(body) < 126 else bytes([0x81, 126]) + struct.pack(">H", len(body))) + body


class Cdp(unittest.TestCase):
    def cdp(self, chunks):
        x = c._Cdp.__new__(c._Cdp)
        x.sock, x.buf, x.id, x.events, x.closed = FakeSock(chunks), b"", 0, [], False
        return x

    def test_answers_by_id_keep_events_and_survive_split_frames(self):
        ev = frame({"method": "Target.targetCrashed", "params": {"targetId": "T"}})
        ans = frame({"id": 1, "result": {"product": "Chrome/1"}})
        x = self.cdp([ev + ans[:3], ans[3:]])
        self.assertEqual(x.call("Browser.getVersion"), {"product": "Chrome/1"})
        self.assertEqual([e["method"] for e in x.events], ["Target.targetCrashed"])
        self.assertFalse(x.closed)

    def test_a_long_call_is_framed_with_an_extended_length(self):
        x = self.cdp([frame({"id": 1, "result": {}})])
        x.call("Target.createTarget", {"url": c._heavy_page(0)})
        self.assertEqual(x.sock.sent[1], 0x80 | 126)

    def test_a_closed_socket_is_seen(self):
        x = self.cdp([])
        self.assertIsNone(x.call("Browser.getVersion"))
        self.assertTrue(x.closed)


if __name__ == "__main__":
    unittest.main()
