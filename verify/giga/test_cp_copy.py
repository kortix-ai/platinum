"""Offline oracles for cp_copy.py: what a copy of the control plane loads before the server is TypeScript that Bun takes,
with every check's stand-in after it, and it still puts each listener on loopback. A preload that does not load ends the
copy at once, and its check reads only "the copy exited with 1" (apps.build_own_store on the lane, 2026-12-29: its
stand-in named a constant `listen`, as LOOPBACK did). Needs bun, which the CI job that runs these installs. No host."""
import importlib
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import cp_copy  # noqa: E402


def standins():
    """Each module here that hands a stand-in of its own (STANDIN) to with_copy, by name."""
    for f in sorted(HERE.glob("*.py")):
        text = f.read_text()
        if f.name.startswith("test_") or "with_copy(" not in text or "STANDIN = " not in text:
            continue
        # A stand-in may have marks the check fills in (checks_apps_repos.py: @HAS@): a number takes their place.
        yield f.stem, re.sub(r"@[A-Z]+@", "1", importlib.import_module(f.stem).STANDIN)


def sent(standin):
    """The preload that with_copy hands the control plane's box for this stand-in."""
    asked = []

    def cp_run(_ctx, _cmd, timeout, stdin):
        asked.append(json.loads(stdin))
        return "SEEN {}"

    ctx = SimpleNamespace(t=SimpleNamespace(meta={}, api="https://cp.example", key="k"))
    with patch.object(cp_copy, "cp_run", cp_run):
        cp_copy.with_copy(ctx, standin, "")
    return asked[0]["standin"]


def bun(*args, preload=None, main=None):
    with tempfile.TemporaryDirectory(prefix="giga-cp-copy-") as d:
        files = []
        for name, text in (("preload.ts", preload), ("main.ts", main)):
            if text is not None:
                (Path(d) / name).write_text(text)
                files.append(str(Path(d) / name))
        argv = [a.format(*files) for a in args]
        return subprocess.run(["bun", *argv], capture_output=True, text=True, timeout=60)


def loads(preload):
    """Bun reads it as TypeScript: what a copy fails on before it runs a line."""
    r = bun("build", "--no-bundle", "{0}", preload=preload)
    return r.returncode, r.stderr.strip()[:400]


# Two servers, one asked for on every address and one on a public port: each is given loopback.
LISTEN = """
const s = Bun.serve({ hostname: '0.0.0.0', port: 0, fetch: () => new Response('') });
const l = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } });
console.log(JSON.stringify([s.hostname, l.hostname]));
s.stop(true); l.stop(true);
"""


class Preload(unittest.TestCase):
    def test_every_stand_in_loads(self):
        found = dict(standins())
        self.assertIn("checks_apps_own_store", found)  # the one that did not
        for mod, standin in found.items():
            with self.subTest(mod):
                self.assertEqual(loads(sent(standin)), (0, ""))

    def test_a_stand_in_may_name_what_loopback_names(self):
        self.assertEqual(loads(sent("const serve = Bun.serve, listen = Bun.listen;\n")), (0, ""))

    def test_listeners_are_on_loopback(self):
        for name, standin in (("no stand-in", ""), ("own store", dict(standins())["checks_apps_own_store"])):
            with self.subTest(name):
                r = bun("--preload={0}", "{1}", preload=sent(standin), main=LISTEN)
                self.assertEqual((r.returncode, r.stdout.strip()), (0, '["127.0.0.1","127.0.0.1"]'), r.stderr[-400:])


if __name__ == "__main__":
    unittest.main()
