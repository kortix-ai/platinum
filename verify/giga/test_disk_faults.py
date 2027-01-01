"""disk_faults.py on a platform of processes and folders: one that does it right passes, and what each wrong one does is found."""
import http.client
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_disk_faults as checks
import disk_faults as faults
from core import REGISTRY, Fail, Skip


class Fake:
    """An app with a volume: a VM is a process, the volume the folder it has its database in, a saved version a copy of
    that. `wrong` is the one thing it does wrong."""

    def __init__(self, root, wrong=None):
        self.root, self.wrong, self.disk = Path(root), wrong, Path(root) / "disk"
        self.disk.mkdir()
        self.versions, self.unsaved = [], None  # (mount, copy) of each; what only the cache has of a machine that is dark
        self.recovery, self.made, self.held, self.between = None, 0, False, False
        self.live = ("serves", "serves", "serves")  # image, start command, variable
        self.vm = self.boot(self.live)

    # what the platform does by itself

    def boot(self, release):
        """A new VM on the volume; None when its program ended."""
        image, cmd, env = release
        folder = self.root / image
        folder.mkdir(exist_ok=True)
        (folder / "app.py").write_text(faults.PROGRAM)
        (folder / "does").write_text(image)
        self.made += 1
        program = subprocess.Popen([sys.executable, str(folder / "app.py"), cmd], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                                   env={**os.environ, "DOES": env, "PORT": "0", "DB": str(self.disk / "app.db")})
        port = program.stdout.readline()  # where it listens
        if port:
            return SimpleNamespace(program=program, port=int(port), mount=f"m{self.made}")
        program.communicate()
        return None

    def end(self, vm, save=True):
        """A VM is deleted, or its machine goes dark: a power cut for its program."""
        vm.program.kill()
        vm.program.communicate()
        if save:
            self.versions.append((vm.mount, self.copy(f"v{len(self.versions)}")))

    def down(self, save=True):
        vm, self.vm = self.vm, None
        if vm:
            self.end(vm, save)

    def copy(self, name):
        return shutil.copytree(self.disk, self.root / name)

    def restore(self, copy):
        shutil.rmtree(self.disk)
        shutil.copytree(copy, self.disk) if copy else self.disk.mkdir()

    def last(self):
        return self.versions[-1][1] if self.versions else None

    def content(self):
        return {f.name: f.read_bytes() for f in self.disk.iterdir()}

    def recover(self):
        self.restore(self.unsaved or self.last())
        self.vm = self.boot(self.live)

    # what a case uses

    def say(self, method, path):
        vm = self.vm
        if not vm:
            return 503, "not available right now"
        try:
            with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{vm.port}{path}", method=method), timeout=10) as r:
                return r.status, r.read().decode()
        except (OSError, http.client.HTTPException) as e:  # the second: killed in the middle of its answer
            return 0, str(e)

    def deploy(self, image="serves", cmd="serves", env="serves"):
        old, new = self.vm, (image, cmd, env)
        if self.wrong != "both at once":
            self.between = True
            self.down(save=self.wrong != "an older version")
            if self.wrong == "an older version":
                self.restore(self.last())
            time.sleep(0.2)
        was = self.content()
        if self.wrong == "both at once":
            self.vm = None  # SQLite lets one write at a time: under load the new one waited in vain, and ended
        vm = self.boot(new)
        if self.wrong == "both at once":
            self.vm = old
            self.say("POST", "/commit?n=0")  # the old one serves on until the new one is found healthy
            self.end(old)
        self.between = False
        if vm:
            self.vm, self.live, self.held = vm, new, False
            return "live"
        other = new[0] != self.live[0] or (new[1] != self.live[1] and self.wrong != "the image alone is the code")
        wrote = other and self.content() != was
        self.held = wrote or (self.held and self.wrong != "forgets at the next release")
        if not self.held or self.wrong == "always goes back":
            self.vm = self.boot(self.live)
        return "failed"

    def mounts(self):
        return [mount for mount, _ in self.versions]

    def state(self):
        return "running" if self.vm or self.wrong == "says nothing" else "degraded"

    def stop(self):
        self.down()

    def start(self):
        self.vm = self.boot(self.live)

    def outsiders(self):
        time.sleep(0.02)
        got = self.wrong == "others while no VM has it" and not self.vm or self.wrong == "others between two VMs" and self.between
        return ["a sandbox mounted it"] if got else []

    def host_off(self):
        self.down(save=False)
        self.unsaved = self.copy("unsaved")
        self.restore(None)
        if self.wrong == "starts elsewhere by itself":
            self.recover()

    def person(self):
        self.recovery = threading.Timer(0.3, self.recover)
        self.recovery.start()

    def again_off(self):
        self.recovery.cancel()
        if self.wrong == "recovers once":
            self.unsaved = None

    def evict(self):
        if self.wrong == "keeps it in the cache alone":
            self.unsaved = None

    def close(self):
        if self.recovery:
            self.recovery.join()
        self.down(save=False)


CASES = {
    "deploys": faults.deploys,
    "failed releases": partial(faults.failed_releases, watch=2),
    "another start command": partial(faults.other_command, watch=2),
    "a variable that migrates": faults.by_variable,
    "nobody else": faults.nobody_else,
    "a dark machine": partial(faults.host_lost, watch=2),
    "a dark machine, and the cache lets go": partial(faults.host_lost, evict=True, watch=2),
    "a dark machine, and the next one too": partial(faults.host_lost, twice=True, watch=2),
}
WRONG = {  # what the platform does -> the case that finds it, and what that says
    "both at once": ("deploys", "wrote again after another one had"),
    "an older version": ("deploys", "acknowledged commits are gone"),
    "always goes back": ("failed releases", "other code wrote and failed, and yet a program serves again"),
    "forgets at the next release": ("failed releases", "and then a fix failed, and yet a program serves again"),
    "the image alone is the code": ("another start command", "wrote and failed, and yet a program serves again"),
    "says nothing": ("a variable that migrates", "the app is running"),
    "others while no VM has it": ("nobody else", "while the app was stopped, somebody else got at its volume"),
    "others between two VMs": ("nobody else", "during a deploy, somebody else got at its volume"),
    "starts elsewhere by itself": ("a dark machine", "nobody said that it is off, and yet a program serves again"),
    "keeps it in the cache alone": ("a dark machine, and the cache lets go", "acknowledged commits are gone"),
    "recovers once": ("a dark machine, and the next one too", "acknowledged commits are gone"),
}


def ends(job):
    """How a case ends on a platform that does this wrong: (commits, longest gap), or what it says."""
    case, wrong = job
    with tempfile.TemporaryDirectory() as root:
        place = Fake(root, wrong)
        try:
            return CASES[case](place, back=15)
        except Fail as e:
            return str(e)
        finally:
            place.close()


class Cases(unittest.TestCase):
    def on(self, jobs):
        with ThreadPoolExecutor(6) as pool:
            return list(zip(jobs, pool.map(ends, jobs)))

    def test_a_platform_that_does_it_right_passes_every_case(self):
        for (case, _), end in self.on([(case, None) for case in CASES]):
            with self.subTest(case):
                self.assertIsInstance(end, tuple, end)
                self.assertGreaterEqual(end[0], 80)
                self.assertGreater(end[1], 0.2)

    def test_what_a_platform_does_wrong_is_found(self):
        for (case, wrong), end in self.on([(case, wrong) for wrong, (case, _) in WRONG.items()]):
            with self.subTest(wrong):
                self.assertIn(WRONG[wrong][1], end)


class Judge(unittest.TestCase):
    A, B = [0, "a"], [0, "b"]  # each program's start

    def judged(self, rows, sent=4, heard=3, integrity="ok", mounts=("m1", None, "m1", "m2")):
        return faults.judge(range(1, sent + 1), range(1, heard + 1), {"rows": rows, "integrity": integrity}, mounts)

    def test_two_programs_one_after_the_other_are_fine(self):
        rows = [self.A, [1, "a"], [2, "a"], self.B, [3, "b"]]
        self.assertEqual(self.judged(rows), [])  # 4 was never acknowledged, and is not there
        self.assertEqual(self.judged([*rows, [4, "b"]]), [])  # or it is

    def test_each_thing_that_is_wrong_is_said(self):
        good = [self.A, [1, "a"], [2, "a"], self.B, [3, "b"]]
        for says, how in {
            "1 of 3 acknowledged commits are gone: #2 to #2": {"rows": [self.A, [1, "a"], self.B, [3, "b"]]},
            "1 commits are there twice, the first is #3": {"rows": [*good, [3, "b"]]},
            "1 commits are there that nobody sent, the first is #9": {"rows": [*good, [9, "b"]]},
            "the database is damaged: row 7 missing": {"rows": good, "integrity": "row 7 missing"},
            "program a wrote again after another one had: two had the volume at once": {"rows": [self.A, [1, "a"], self.B, [2, "a"], [3, "b"]]},
            "mount m1 wrote again after another one had: two had the volume at once": {"rows": good, "mounts": ("m1", "m2", "m1")},
        }.items():
            with self.subTest(says):
                self.assertEqual(self.judged(**how), [says])


class NotYet(unittest.TestCase):
    """No app can have a disk of its own yet: a check says so and is skipped, which is never a pass."""

    REFUSED = "POST /v1/apps -> HTTP 400: {'error': 'writable mounts on apps require a shared volume', 'code': 'volume_not_shared'}"

    def end(self, check, says, meta=()):
        """What the check raises where the platform says that to an app with a disk, and how often it was asked."""
        asked = []

        def create(*_a, **_kw):
            asked.append(1)
            raise Fail(says)

        ctx = SimpleNamespace(t=SimpleNamespace(name="offline", meta=dict(meta)))
        vols = SimpleNamespace(make=lambda _tag: ("disk", {}), cleanup=lambda: None)
        with patch.multiple(checks, Vols=lambda _ctx: vols, apps_on=lambda _ctx: nullcontext(SimpleNamespace(create=create)), _folder=lambda *_a: {}):
            with self.assertRaises((Fail, Skip)) as raised:
                REGISTRY[check].fn(ctx)
        return raised.exception, len(asked)

    def test_every_check_of_an_app_skips_with_what_the_platform_said_and_asks_once(self):
        ids = [i for i in REGISTRY if i.startswith("apps.disk.")]
        self.assertEqual(len(ids), 8)
        with patch.dict(checks._NO_DISKS, clear=True):
            ends = [self.end(i, self.REFUSED, {"machine": dict.fromkeys(("off", "again_off", "gone", "evict", "on"), "true")}) for i in ids]
        for e, _ in ends:
            self.assertIsInstance(e, Skip)
            self.assertIn("volume_not_shared", str(e))
        self.assertEqual([asked for _, asked in ends], [1] + [0] * 7)

    def test_any_other_refusal_is_a_failure(self):
        with patch.dict(checks._NO_DISKS, clear=True):
            e, _ = self.end("apps.disk.deploys", "POST /v1/apps -> HTTP 500: {}")
        self.assertIsInstance(e, Fail)

    def test_a_target_that_cannot_turn_a_machine_off_is_skipped_before_anything_is_made(self):
        e, asked = self.end("apps.disk.host_lost_evicted", self.REFUSED, {"machine": {"off": "true", "gone": "true"}})
        self.assertIsInstance(e, Skip)
        self.assertIn("meta.machine has no evict, on", str(e))
        self.assertEqual(asked, 0)


if __name__ == "__main__":
    unittest.main()
