import unittest
from unittest.mock import Mock

from checks_template import boot_candidates, every_ready
from core import Fail


class BootCandidates(unittest.TestCase):
    def test_skips_other_checks_throwaway_templates(self):
        rows = [{"name": "giga-patch-20261205t195426-07f74c", "state": "ready"},
                {"name": "giga-img-1796500000", "state": "ready"},
                {"name": "giga-drv-x", "state": "ready"},
                {"name": "live-browser-us-en-bare-84d66f8d-202612210135", "state": "ready"},
                {"name": "live-browser-us-en-managed-97117124-202612210309", "state": "ready"},
                {"name": "headful-browser-de0a4992", "state": "ready"},
                {"name": "giga-deep-20261205t19542", "state": None},
                {"name": "building", "state": "building"},
                {"state": "ready"}]
        self.assertEqual([t["name"] for t in boot_candidates(rows)],
                         ["headful-browser-de0a4992", "giga-deep-20261205t19542"])

    def test_a_reserved_template_is_skipped_with_a_note_not_failed(self):
        # 2026-12-06 preprod gate: a reserved template -> 403 template_reserved (live-browser-* are no longer
        # candidates at all; any other reserved template is still skipped this way).
        ctx = Mock()
        ctx.t.shape = (1, 1024, 4)
        ctx.req.return_value = (200, [{"name": "reserved-x", "state": "ready"}, {"name": "plain", "state": "ready"}], {})

        def create(template=None, **_):
            if template == "reserved-x":
                raise Fail("create reserved-x 4c/8192MB -> HTTP 403: {'error': 'this template is reserved"
                           " for Platinum Browsers; create a browser with POST /v1/browsers', 'code': 'template_reserved'}")
            return ("sbx-plain", {})
        ctx.create.side_effect = create
        ctx.exec.return_value = ["boot-ok\n"]
        every_ready(ctx)
        self.assertIn("reserved-x is reserved for Platinum Browsers", ctx.note.call_args.args[0])
        self.assertEqual([c.kwargs.get("template") for c in ctx.create.call_args_list], ["reserved-x", "plain"])

    def test_any_other_refusal_still_fails(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 4)
        ctx.req.return_value = (200, [{"name": "plain", "state": "ready"}], {})
        ctx.create.side_effect = Fail("create plain -> HTTP 403: {'code': 'forbidden'}")
        with self.assertRaises(Fail):
            every_ready(ctx)

    def test_caps_at_six(self):
        self.assertEqual(len(boot_candidates([{"name": f"t{i}", "state": "ready"} for i in range(9)])), 6)


if __name__ == "__main__":
    unittest.main()
