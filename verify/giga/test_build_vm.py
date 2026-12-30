"""Offline oracles for template.build_in_vm: what counts as a build in a VM, and that nothing it built stays.
No API, no host."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import checks_build_vm as vm
from core import Fail

IN_VM = "build-vm-fixture: disks pt-root pt-build-ctx pt-build-out pt-build-tools \n"
ON_HOST = "build-vm-fixture: disks \n"


def run(disks=IN_VM, first="ready", second="failed", says=True, holds=None):
    """The check on a target where the builds end so. Its Fail, or None, and the templates it dropped."""
    dropped, marks = [], []

    class Ctx:
        def metric(self, *_): pass
        def exec(self, sid, _cmd): return ((marks[0] + marks[0].upper()) if holds is None and sid == "sbx_1" else str(holds), 0, 0)

    def build(_ctx, name, files):
        if "mark" in files:
            marks.append(files["mark"])
        return "tpl_fails" if name.endswith("-fails") else "tpl_builds"

    def ended(_ctx, tid):
        # The step itself is in every log, and is no proof.
        return (first, vm.STEP + disks) if tid == "tpl_builds" else (second, f"STEP 2/2: RUN echo no-{marks[0]}\n" + (f"no-{marks[0]}\n" if says else ""))

    with patch.multiple(vm, need_hosts=lambda *_: None, _build=build, _ended=ended, create_bare=lambda *_: ("sbx_1", {}),
                        drop_template=lambda _ctx, t: dropped.append(t)):
        try:
            getattr(vm.build_in_vm, "__wrapped__", vm.build_in_vm)(Ctx())
        except Fail as e:
            return str(e), dropped
    return None, dropped


class BuildInVm(unittest.TestCase):
    def test_a_build_in_a_vm_passes(self):
        self.assertEqual(run(), (None, ["tpl_builds", "tpl_fails"]))

    def test_what_fails(self):
        for want, change in {
            "no step of the build saw": {"disks": ON_HOST},
            "the build ended failed": {"first": "failed"},
            "a sandbox of the template has": {"holds": "other"},
            "whose step fails ended ready": {"second": "ready"},
            "and its log ends": {"says": False},
        }.items():
            with self.subTest(want):
                said, dropped = run(**change)
                self.assertIn(want, said or "it passed")
                self.assertIn("tpl_builds", dropped)


if __name__ == "__main__":
    unittest.main()
