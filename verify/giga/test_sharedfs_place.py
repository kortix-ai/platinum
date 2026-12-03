"""checks_sharedfs._place: a host the scheduler passes over for a while (a deeper command queue,
e.g. two backups in flight) still gets its sandboxes; the retries wait for it instead of failing
after a burst of creates that all land on its peer."""
import unittest
from unittest.mock import patch

import checks_sharedfs as c
from core import Fail


class FakeCtx:
    def __init__(self, landing):
        self.landing = list(landing)          # host of each create, in order
        self.hosts, self.deleted, self.n = {}, [], 0
        self.t = type("T", (), {"meta": {}})()

    def create(self, template=None, **_):
        self.n += 1
        sid = f"sbx_{self.n}"
        self.hosts[sid] = self.landing.pop(0)
        return sid, 1.0

    def delete(self, sid):
        self.deleted.append(sid)


class Clock:
    def __init__(self):
        self.t = 0.0
        self.slept = []

    def mono(self):
        return self.t

    def sleep(self, s):
        self.slept.append(s)
        self.t += s


class PlaceTest(unittest.TestCase):
    def run_place(self, landing, per_host=1):
        ctx, clk = FakeCtx(landing), Clock()
        with patch.object(c, "_host_of", lambda ctx, sid: ctx.hosts[sid]), \
                patch.object(c.time, "monotonic", clk.mono), patch.object(c.time, "sleep", clk.sleep):
            return ctx, clk, c._place(ctx, ["A", "B"], per_host)

    def test_waits_for_a_host_ranked_last(self):
        # B is passed over for its first four creates (as .178 was while it ran two backups)
        ctx, clk, got = self.run_place(["A", "A", "A", "A", "A", "B"])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_6"]})
        self.assertEqual(ctx.deleted, ["sbx_2", "sbx_3", "sbx_4", "sbx_5"])
        self.assertEqual(clk.slept, [5.0, 10.0, 20.0, 40.0])

    def test_no_wait_when_placement_lands(self):
        ctx, clk, got = self.run_place(["A", "B", "A", "B"], per_host=2)
        self.assertEqual(got, {"A": ["sbx_1", "sbx_3"], "B": ["sbx_2", "sbx_4"]})
        self.assertEqual(clk.slept, [])

    def test_gives_up_within_the_bounds(self):
        with self.assertRaises(Fail) as e:
            self.run_place(["A"] * 50)
        # the pauses (5, 10, 20, 40, 60, 60, then the 45 s left) fill the window: 7 tries over 240 s
        self.assertIn("could not place 1 sandbox(es) on B in 7 tries over 240 s", str(e.exception))

    def test_outlasts_a_host_busy_past_two_minutes(self):
        # B passed over for six creates, 135 s (two backups back to back): the seventh, at 195 s, lands
        ctx, clk, got = self.run_place(["A"] * 7 + ["B"])
        self.assertEqual(got, {"A": ["sbx_1"], "B": ["sbx_8"]})
        self.assertEqual(clk.slept, [5.0, 10.0, 20.0, 40.0, 60.0, 60.0])


if __name__ == "__main__":
    unittest.main()
