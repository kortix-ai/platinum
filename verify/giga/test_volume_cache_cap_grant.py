"""Failure-path checks for the cache cap check's temporary operator grant."""
import contextlib
import unittest
from unittest.mock import patch

import checks_volume_cache as c
from core import Fail


class Ctx:
    @contextlib.contextmanager
    def cleanup_phase(self, **kw):
        yield

    def req(self, method, path, *args, **kw):
        if path == '/v1/me':
            return 200, {'orgId': 'fixture'}, {}
        raise RuntimeError('injected entry delete failure')


class GrantTests(unittest.TestCase):
    def test_unavailable_never_mutates_grant(self):
        for failure in (503, RuntimeError('connection failure')):
            with self.subTest(failure=failure), patch.object(c, '_operator_key', return_value='fixture'), \
                 patch.object(c, '_caches_answer', **({'side_effect': failure} if isinstance(failure, Exception) else {'return_value': failure})), \
                 patch.object(c, '_grant') as grant:
                with self.assertRaises((Fail, RuntimeError)):
                    c.namespace_bytes(Ctx())
                grant.assert_not_called()

    def test_restore_on_entry_or_volume_cleanup_failure(self):
        for cleanup_fails in (False, True):
            with self.subTest(cleanup_fails=cleanup_fails), \
                 patch.object(c, '_operator_key', return_value='fixture'), \
                 patch.object(c, '_caches_answer', return_value=404), \
                 patch.object(c.g, 'until'), patch.object(c, '_grant', return_value={'old': {}}) as grant, \
                 patch.object(c, 'Vols') as vols:
                vols.return_value.make.return_value = ('source', {'id': 'volume'})
                if cleanup_fails:
                    vols.return_value.cleanup.side_effect = RuntimeError('volume cleanup failure')
                ctx = Ctx()
                original = ctx.req
                saves = 0
                def req(method, path, *args, **kw):
                    nonlocal saves
                    if method == 'POST':
                        saves += 1
                        if saves == 1:
                            return 201, {'id': 'entry'}, {}
                        raise RuntimeError('body failure')
                    return original(method, path, *args, **kw)
                ctx.req = req
                with patch.object(c, 'must_put'):
                    with self.assertRaises(RuntimeError):
                        c.namespace_bytes(ctx)
                vols.return_value.cleanup.assert_called_once()
                self.assertEqual(grant.call_args.args[-1], {'unset': ['cacheMaxGiB']})


if __name__ == '__main__':
    unittest.main()
