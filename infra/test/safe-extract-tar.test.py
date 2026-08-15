#!/usr/bin/env python3
import io
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest


SCRIPT = pathlib.Path(__file__).parents[1] / "scripts" / "safe-extract-tar.py"


def make_tar(path: pathlib.Path, entries: list[tuple[str, bytes | None, str | None, bytes]]) -> None:
    with tarfile.open(path, "w") as archive:
        for name, kind, link, body in entries:
            info = tarfile.TarInfo(name)
            if kind == b"2":
                info.type = tarfile.SYMTYPE
                info.linkname = link or ""
            elif kind == b"1":
                info.type = tarfile.LNKTYPE
                info.linkname = link or ""
            elif kind == b"3":
                info.type = tarfile.CHRTYPE
            else:
                info.type = tarfile.REGTYPE
                info.size = len(body)
            archive.addfile(info, io.BytesIO(body) if body else None)


class SafeExtractTarTest(unittest.TestCase):
    def extract(self, entries):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = pathlib.Path(temp.name)
        tar_path = root / "input.tar"
        destination = root / "out"
        destination.mkdir()
        make_tar(tar_path, entries)
        result = subprocess.run(
            [sys.executable, str(SCRIPT), str(tar_path), str(destination)],
            text=True,
            capture_output=True,
            check=False,
        )
        return result, destination

    def test_rejects_parent_and_absolute_paths(self):
        for name in ("../escaped", "/etc/escaped"):
            with self.subTest(name=name):
                result, _ = self.extract([(name, None, None, b"owned")])
                self.assertNotEqual(result.returncode, 0)

    def test_rejects_symlink_ancestor_and_escaping_links(self):
        result, _ = self.extract(
            [
                ("pivot", b"2", "../../outside", b""),
                ("pivot/owned", None, None, b"owned"),
            ]
        )
        self.assertNotEqual(result.returncode, 0)

    def test_rejects_special_files(self):
        result, _ = self.extract([("device", b"3", None, b"")])
        self.assertNotEqual(result.returncode, 0)

    def test_preserves_safe_merged_usr_symlink(self):
        result, destination = self.extract(
            [
                ("usr/lib/libok", None, None, b"ok"),
                ("lib", b"2", "usr/lib", b""),
                ("lib-hard", b"1", "usr/lib/libok", b""),
            ]
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((destination / "lib" / "libok").read_bytes(), b"ok")
        self.assertEqual((destination / "lib-hard").read_bytes(), b"ok")

    def test_rebases_absolute_in_guest_links_without_touching_the_host(self):
        result, destination = self.extract(
            [
                ("bin/busybox", None, None, b"busybox"),
                ("bin/sh", b"2", "/bin/busybox", b""),
                ("bin/hard", b"1", "/bin/busybox", b""),
            ]
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(os.readlink(destination / "bin/sh"), "busybox")
        self.assertEqual((destination / "bin/sh").read_bytes(), b"busybox")
        self.assertEqual((destination / "bin/hard").read_bytes(), b"busybox")

    def test_rejects_absolute_links_that_normalize_outside_the_guest(self):
        result, _ = self.extract([("pivot", b"2", "/../../etc/passwd", b"")])
        self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
