"""Local tests for checks_browsers.browsers_pause_keeps_tabs's verdicts; they do not replace the live check."""
import unittest
from unittest.mock import Mock

import checks_browsers as c
from core import Fail, Skip

SID = "sbx_01JPAUSEKEEPSTABS000000000"


def fake_ctx(sandboxes=200, hosts=200, metadata=None):
    """A target whose admin reads place SID on host_a, whose metadata is `metadata`."""
    def req(method, path, body=None, **kw):
        if path.startswith("/internal/admin/sandboxes.json"):
            return sandboxes, {"rows": [{"id": SID, "hostId": "host_a"}]} if sandboxes == 200 else {}, 1
        if path == "/internal/admin/hosts.json":
            return hosts, [{"id": "host_b", "metadata": {}}, {"id": "host_a", "metadata": metadata or {}}] if hosts == 200 else {}, 1
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx


class PauseKeepsTabsVerdicts(unittest.TestCase):
    def test_an_old_host_agent_is_a_skip(self):
        with self.assertRaises(Skip) as e:
            c._memory_not_saved(fake_ctx(metadata={"snapRepushV": 1}), "op", SID, 1, False)
        self.assertIn("host_a", str(e.exception))

    def test_a_host_that_honours_the_hint_is_a_fail(self):
        with self.assertRaises(Fail) as e:
            c._memory_not_saved(fake_ctx(metadata={"forkKeepMemoryV": 1}), "op", SID, 2, False)
        self.assertIn("forkKeepMemoryV=1", str(e.exception))

    def test_no_version_signal_is_a_fail_that_names_the_agent(self):
        for ctx in (fake_ctx(sandboxes=403), fake_ctx(hosts=500)):
            with self.assertRaises(Fail) as e:
                c._memory_not_saved(ctx, "op", SID, 1, None)
            self.assertIn("may lack keepForkMemory", str(e.exception))

    def test_the_flag_is_put_back_to_false_not_to_what_it_read(self):
        src = open(c.__file__).read()
        body = src[src.index("def browsers_pause_keeps_tabs("):]
        body = body[:body.index("\n\n\n")]
        self.assertIn('{"value": False}', body)
        self.assertNotIn("bool(old)", body)


if __name__ == "__main__":
    unittest.main()
