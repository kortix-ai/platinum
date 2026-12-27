"""A check that defines its body and never calls it passes in 0 ms and tests nothing, as two shared volume checks did
from 2026-12-07 to 2026-12-28."""
import ast
import glob
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))


def never_called(src):
    """The functions defined inside a @check function that nothing else in it names, as (check, function). Not the methods
    of a class: its user calls them."""
    out = []
    for f in ast.walk(ast.parse(src)):
        if not any(isinstance(d, ast.Call) and ast.unparse(d.func) in ("check", "core.check") for d in getattr(f, "decorator_list", ())):
            continue
        methods = {id(m) for c in ast.walk(f) if isinstance(c, ast.ClassDef) for m in c.body}
        for inner in (n for n in ast.walk(f) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n is not f and id(n) not in methods):
            own = set(map(id, ast.walk(inner)))
            if not any(isinstance(n, ast.Name) and n.id == inner.name and id(n) not in own for n in ast.walk(f)):
                out.append((f.name, inner.name))
    return out


class CheckBodiesCalled(unittest.TestCase):
    def test_every_check_calls_what_it_defines(self):
        files = sorted(glob.glob(os.path.join(HERE, "*.py")))
        checks = 0
        for p in files:
            with open(p) as f:
                src = f.read()
            checks += src.count("\n@check(")
            self.assertEqual(never_called(src), [], f"{os.path.basename(p)}: defined in a check and never called, so the check may test nothing")
        self.assertGreater(checks, 500, "the checks were not found")

    def test_the_guard_sees_it(self):
        head = '@check("a.b", "volume")\ndef a_b(ctx):\n    """Doc naming body."""\n    def body(vols):\n        return body\n'
        self.assertEqual(never_called(head), [("a_b", "body")])
        self.assertEqual(never_called(head + "    _run(ctx, body)\n"), [])


if __name__ == "__main__":
    unittest.main()
