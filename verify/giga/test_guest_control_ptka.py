"""checks_guest_control_memory: pt-ka is judged only when the guest runs its host's current build (local, fake guest)."""
import json
import unittest
from unittest import mock

import checks_guest_control_memory as c
from core import Fail, Skip

NEW, OLD = "a" * 64, "b" * 64


class Guest:
    def __init__(self, guest_ka=NEW, ka_out=0, agent_out=0, wakes=(10, 11)):
        self.guest_ka, self.metrics, self.notes = guest_ka, {}, []
        self.got = {"invm-agent": {"pid": 7, "pushed_out": agent_out, "disks": 1, "VmRSS": 1, "RssAnon": 1, "RssFile": 1},
                    "pt-ka": {"pid": 9, "pushed_out": ka_out, "disks": 1, "VmRSS": 1, "RssAnon": 1, "RssFile": 1}}
        self.wakes = list(wakes)

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        if cmd.startswith("sha256sum"):
            return (self.guest_ka + "\n", 0, 5)
        if "STALL" in cmd or "pt-control/io.max" in cmd or "import ctypes" in cmd:
            return (json.dumps(self.got), 0, 5)
        w = self.wakes[0] if len(self.wakes) == 1 else self.wakes.pop(0)
        return (f"{w}\n", 0, 5)

    def metric(self, k, v):
        self.metrics[k] = v

    def note(self, m):
        self.notes.append(m)


def run(guest, host_ka=NEW, host_err=None):
    def host_ssh(cmd, timeout=0, ctx=None, sid=None):
        if host_err:
            raise host_err
        return host_ka + "\n"
    with mock.patch.object(c.g, "host_ssh", host_ssh), mock.patch.object(c.g, "state_of", lambda ctx, sid: "running"), \
            mock.patch.object(c.time, "sleep", lambda s: None):
        judge = c.ptka_is_current(guest, "sbx_t") is not False
        return c.stalled(guest, "sbx_t", "idle", judge_ptka=judge)


class PtkaJudged(unittest.TestCase):
    def test_the_hosts_build_is_judged(self):
        with self.assertRaises(Fail) as e:
            run(Guest(ka_out=4096))
        self.assertIn("pt-ka was not locked", str(e.exception))

    def test_an_older_template_build_is_recorded_not_judged(self):
        g = Guest(guest_ka=OLD, ka_out=999424, wakes=(10,))
        self.assertEqual(run(g), 7)
        self.assertEqual(g.metrics["idle_pt_ka_template_pushed_out_bytes"], 999424)
        self.assertEqual(len(g.notes), 2)  # its pages, and its paused pings

    def test_an_unread_host_judges_as_before(self):
        with self.assertRaises(Fail):
            run(Guest(guest_ka=OLD, ka_out=4096), host_err=Skip("no host access"))
        with self.assertRaises(Fail):
            run(Guest(guest_ka=OLD, ka_out=4096), host_ka="")

    def test_invm_agent_is_always_judged(self):
        with self.assertRaises(Fail) as e:
            run(Guest(guest_ka=OLD, agent_out=8192))
        self.assertIn("invm-agent was not locked", str(e.exception))

    def test_a_stopped_keepalive_of_the_hosts_build_fails(self):
        with self.assertRaises(Fail) as e:
            run(Guest(wakes=(10,)))
        self.assertIn("keepalive stopped", str(e.exception))


if __name__ == "__main__":
    unittest.main()
