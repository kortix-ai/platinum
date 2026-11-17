"""Local tests for checks_deep_compat's Daytona page-2 assertion; they do not replace the live check."""
import unittest

import checks_deep_compat as c
from core import Fail


def page(item_id, total, cursor="c1"):
    return {"items": [{"id": item_id}], "nextCursor": cursor, "total": total}


class Verdict(unittest.TestCase):
    def test_a_different_item_is_ok(self):
        self.assertEqual(c.page_two_verdict(page("a", 5), page("b", 5)), "ok")

    def test_a_repeat_the_org_growth_explains_is_a_shift(self):
        # PR #3355 lane run: a parallel check created a box between the two reads.
        self.assertEqual(c.page_two_verdict(page("a", 5), page("a", 6)), "shifted")

    def test_a_repeat_with_the_set_unchanged_is_a_bug(self):
        self.assertEqual(c.page_two_verdict(page("a", 5), page("a", 5)), "repeat")

    def test_no_total_cannot_excuse_a_repeat(self):
        self.assertEqual(c.page_two_verdict({"items": [{"id": "a"}]}, {"items": [{"id": "a"}]}), "repeat")


class FakeCtx:
    """The offset cursor over a list newest first; `grow` boxes are created before each page-2 read."""

    def __init__(self, ids, grow):
        self.ids, self.grow, self.notes, self.n = list(ids), list(grow), [], 0

    def req(self, method, path, timeout=60):
        if "cursor=" not in path:
            return 200, {"items": self.ids[:1] and [{"id": self.ids[0]}], "nextCursor": "o1", "total": len(self.ids)}, 1
        for _ in range(self.grow.pop(0) if self.grow else 0):
            self.n += 1
            self.ids.insert(0, f"new{self.n}")
        return 200, {"items": [{"id": self.ids[1]}], "nextCursor": None, "total": len(self.ids)}, 1

    def note(self, s):
        self.notes.append(s)


class PageTwo(unittest.TestCase):
    def test_a_create_between_the_reads_is_read_again_and_passes(self):
        ctx = FakeCtx(["a", "b", "c"], grow=[1, 0])
        c._check_page_two(ctx, "/api/daytona")
        self.assertEqual(len(ctx.notes), 1)

    def test_a_quiet_org_passes_at_once(self):
        ctx = FakeCtx(["a", "b"], grow=[0])
        c._check_page_two(ctx, "/api/daytona")
        self.assertEqual(ctx.notes, [])

    def test_an_org_that_never_stops_growing_still_fails(self):
        ctx = FakeCtx(["a", "b"], grow=[1, 1, 1])
        with self.assertRaises(Fail):
            c._check_page_two(ctx, "/api/daytona", tries=3)


if __name__ == "__main__":
    unittest.main()
