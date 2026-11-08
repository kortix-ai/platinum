"""Local oracle validation; not a substitute for a candidate live run."""
import unittest
from unittest.mock import patch
import checks_resident_mount_start as c
from core import Fail, REGISTRY


class Fake:
    def __init__(self, bad_id=False, bad_bytes=False):
        self.bad_id, self.bad_bytes = bad_id, bad_bytes
        self.started = False
        self.value = ''
        self.writes = []
    def mount(self, ctx, sid, path):
        return {'id': 'changed' if self.started and self.bad_id else 'mount-one', 'state': 'mounted'}
    def exec(self, sid, cmd):
        if cmd.startswith('printf'):
            self.value = cmd.split("'")[1]
            self.writes.append(self.value)
            return '', 0, 1
        return ('corrupt' if self.bad_bytes else self.value), 0, 1


class ResidentStart(unittest.TestCase):
    def run_cycles(self, f):
        with patch.object(c, 'mount_of', f.mount), patch.object(c.g, 'stop') as stop, \
             patch.object(c.g, 'start', side_effect=lambda *_: setattr(f, 'started', True)) as start:
            c.cycles(f, 'box')
            self.assertEqual(stop.call_count, 2)
            self.assertEqual(start.call_count, 2)
    def test_registered_and_two_distinct_writes(self):
        self.assertEqual(REGISTRY['volume.deep.resident_mounted_start_cycles'].kind, 'correctness')
        f = Fake(); self.run_cycles(f)
        self.assertEqual(f.writes, ['resident-cycle-0', 'resident-cycle-1'])
    def test_replaced_mount_fails(self):
        with self.assertRaisesRegex(Fail, 'lost resident mount'):
            self.run_cycles(Fake(bad_id=True))
    def test_lost_bytes_fail(self):
        with self.assertRaisesRegex(Fail, 'wrong bytes'):
            self.run_cycles(Fake(bad_bytes=True))


if __name__ == '__main__':
    unittest.main()
