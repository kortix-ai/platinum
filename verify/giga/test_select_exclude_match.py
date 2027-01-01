"""giga.py select(): --exclude and --match take id substrings (the bench's org-B routing)."""
import types
import unittest

import giga


def chk(cid, cost="light", kind="correctness", category="x"):
    return types.SimpleNamespace(id=cid, cost=cost, kind=kind, category=category)


REG = {c.id: c for c in (chk("account.capacity_refusal_hides_hosts"), chk("volume.deep.node_share_hot_file"),
                         chk("errors.capacity_refusal_names_resource"), chk("sandbox.create_basic"),
                         chk("volume.deep.big_copy", cost="heavy"))}
TARGET = types.SimpleNamespace(allow=["light", "heavy"])


def args(**kw):
    base = dict(only="correctness", category=None, check=None, cost="light", exclude=None, match=None)
    base.update(kw)
    return types.SimpleNamespace(**base)


ORGB = "node_share,errors.capacity_refusal_names_resource,account.capacity_refusal_hides_hosts"


class SelectExcludeMatch(unittest.TestCase):
    def ids(self, **kw):
        return sorted(c.id for c in giga.select(REG, args(**kw), TARGET))

    def test_exclude_leaves_the_org_b_checks_out_of_the_main_run(self):
        self.assertEqual(self.ids(exclude=ORGB), ["sandbox.create_basic"])

    def test_match_runs_only_them_and_still_honours_cost(self):
        self.assertEqual(self.ids(match=ORGB), ["account.capacity_refusal_hides_hosts",
                                                "errors.capacity_refusal_names_resource",
                                                "volume.deep.node_share_hot_file"])
        self.assertEqual(self.ids(match="big_copy"), [])                  # heavy, and the run is light
        self.assertEqual(self.ids(match="big_copy", cost="heavy"), ["volume.deep.big_copy"])

    def test_the_two_runs_together_cover_the_suite_exactly_once(self):
        main, orgb = self.ids(exclude=ORGB), self.ids(match=ORGB)
        self.assertEqual(sorted(main + orgb), self.ids())
        self.assertFalse(set(main) & set(orgb))

    def test_without_them_nothing_changes_and_empty_items_match_nothing(self):
        self.assertEqual(self.ids(exclude=None, match=None), self.ids())
        self.assertEqual(self.ids(exclude=",,"), self.ids())
        self.assertEqual(self.ids(match=","), [])

    def test_the_cli_offers_both(self):
        import os, subprocess, sys
        out = subprocess.run([sys.executable, "giga.py", "run", "--help"], capture_output=True, text=True,
                             cwd=os.path.dirname(os.path.abspath(__file__))).stdout
        self.assertIn("--exclude", out)
        self.assertIn("--match", out)

if __name__ == "__main__":
    unittest.main()
