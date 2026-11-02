"""Fresh process publication, exercised against an isolated Linux shell guest."""
import concurrent.futures
import hashlib
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest

import checks_startkind as sk
import core


@unittest.skipUnless(sys.platform == "linux" and shutil.which("setsid"),
                     "requires the Linux guest process fixture")
class StateArmingTests(unittest.TestCase):
    def test_rearm_waits_for_new_pid_instead_of_accepting_dead_previous_pid(self):
        with tempfile.TemporaryDirectory(prefix="giga-state-arming-") as directory:
            root = Path(directory)
            old = subprocess.Popen(["sleep", "1000000"], cwd=root, start_new_session=True,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL)
            old.terminate()
            old.wait(timeout=3)
            stale = str(old.pid)
            (root / "giga.pid").write_text(stale + "\n")
            binary = root / "bin"
            binary.mkdir()
            wrapper = binary / "setsid"
            wrapper.write_text(
                "#!/bin/sh\nexec " + shlex.quote(shutil.which("setsid")) +
                " sh -c 'echo $$ > \"$GIGA_ARM_FIXTURE/writer.pid\"; "
                "while [ ! -e \"$GIGA_ARM_FIXTURE/release\" ]; do sleep .01; done; "
                "exec \"$@\"' fixture \"$@\"\n")
            wrapper.chmod(0o700)
            started, pid_read = threading.Event(), threading.Event()
            environment = {"PATH": str(binary) + os.pathsep + os.defpath,
                           "GIGA_ARM_FIXTURE": str(root)}

            def execute(_sid, command, check_rc=True):
                original = command
                command = command.replace("/dev/shm/giga", str(root / "ram"))
                command = command.replace("/run/giga.pid", str(root / "giga.pid"))
                if "setsid sh" in command:
                    started.set()
                result = subprocess.run(["sh", "-c", command], cwd=root, env=environment,
                                        capture_output=True, text=True, timeout=8)
                if check_rc and result.returncode:
                    raise core.Fail("isolated guest command failed: " + result.stderr)
                if original == "cat /run/giga.pid":
                    pid_read.set()
                return result.stdout.replace(str(root / "ram"), "/dev/shm/giga"), result.returncode, 0

            guest = SimpleNamespace(exec=execute)
            pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
            try:
                future = pool.submit(sk.arm_state, guest, "isolated-state-fixture", 1)
                self.assertTrue(started.wait(3), "guest process launch was not reached")
                # Old code reads the dead PID immediately; fixed code waits for publication.
                pid_read.wait(1)
                (root / "release").touch()
                sha, pid = future.result(timeout=8)
                self.assertNotEqual(pid, stale)
                self.assertEqual(pid, (root / "writer.pid").read_text().strip())
                self.assertEqual(pid, (root / "giga.pid").read_text().strip())
                self.assertTrue(Path("/proc", pid).is_dir())
                self.assertEqual(sha, hashlib.sha256((root / "ram").read_bytes()).hexdigest())
                sk.verify_same_machine(guest, "isolated-state-fixture", sha, pid, "re-arm")
            finally:
                (root / "release").touch()
                pool.shutdown(wait=True)
                try:
                    pid = int((root / "writer.pid").read_text().strip())
                    if Path("/proc", str(pid), "cwd").resolve(strict=True) == root:
                        os.killpg(pid, signal.SIGTERM)
                except (FileNotFoundError, ProcessLookupError, ValueError):
                    pass

    def test_dead_unreaped_process_is_not_accepted_as_live_state(self):
        with tempfile.TemporaryDirectory(prefix="giga-state-liveness-") as directory:
            root = Path(directory)
            ram = root / "ram"
            ram.write_bytes(os.urandom(4096))
            sha = hashlib.sha256(ram.read_bytes()).hexdigest()
            process = subprocess.Popen(["sleep", "120"], cwd=root, start_new_session=True,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL)

            def execute(_sid, command, check_rc=True):
                result = subprocess.run(
                    ["sh", "-c", command.replace("/dev/shm/giga", str(ram))],
                    cwd=root, env={"PATH": os.defpath}, capture_output=True, text=True, timeout=5)
                if check_rc and result.returncode:
                    raise core.Fail("isolated guest command failed: " + result.stderr)
                return result.stdout.replace(str(ram), "/dev/shm/giga"), result.returncode, 0

            guest = SimpleNamespace(exec=execute)
            try:
                sk.verify_same_machine(guest, "isolated-state-fixture", sha, str(process.pid), "healthy")
                os.kill(process.pid, signal.SIGTERM)
                stat = Path("/proc", str(process.pid), "stat")
                deadline = time.monotonic() + 3
                state = None
                while time.monotonic() < deadline:
                    state = stat.read_text().rsplit(") ", 1)[1].split()[0]
                    if state == "Z":
                        break
                    time.sleep(.01)
                self.assertEqual(state, "Z")
                self.assertEqual(hashlib.sha256(ram.read_bytes()).hexdigest(), sha)
                with self.assertRaises(core.StateLoss):
                    sk.verify_same_machine(guest, "isolated-state-fixture", sha,
                                           str(process.pid), "dead-unreaped")
                process.wait(timeout=3)
                with self.assertRaises(core.StateLoss):
                    sk.verify_same_machine(guest, "isolated-state-fixture", sha,
                                           str(process.pid), "absent")
            finally:
                process.terminate()
                process.wait(timeout=3)


if __name__ == "__main__":
    unittest.main()