import unittest
from unittest.mock import patch
import checks_held_start as c
from core import Fail, REGISTRY


class Fake:
    def __init__(self):
        self.bad_id = False
        self.bad_bytes = False
        self.started = False
        self.reads = []
    def exec(self, sid, cmd):
        path = cmd.split()[1].removesuffix('/seed.txt')
        self.reads.append(path)
        return ('wrong' if self.bad_bytes else path), 0, 1
    def mount(self, ctx, sid, path):
        return {'id': ('changed' if self.started and self.bad_id else path), 'state': 'mounted'}


class HeldStart(unittest.TestCase):
    def run_cycle(self, f):
        with patch.object(c, 'mount_of', f.mount), patch.object(c.g, 'stop') as stop, \
             patch.object(c.g, 'start', side_effect=lambda *_: setattr(f, 'started', True)) as start:
            c.cycle(f, 'box')
            stop.assert_called_once_with(f, 'box')
            start.assert_called_once_with(f, 'box')
    def test_registration_and_both_bytes(self):
        self.assertEqual(REGISTRY['volume.deep.optional_pair_stop_start'].kind, 'correctness')
        f = Fake(); self.run_cycle(f)
        self.assertEqual(f.reads, ['/optional-a', '/optional-b'])
    def test_lost_identity_fails(self):
        f = Fake(); f.bad_id = True
        with self.assertRaisesRegex(Fail, 'lost or replaced'):
            self.run_cycle(f)
    def test_wrong_bytes_fails(self):
        f = Fake(); f.bad_bytes = True
        with self.assertRaisesRegex(Fail, 'wrong bytes'):
            self.run_cycle(f)


if __name__ == '__main__':
    unittest.main()
