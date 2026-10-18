#!/usr/bin/env python3
"""check_docs.json: every giga check id -> the first sentence of its docstring, for the panel.

The panel never shows a bare check id: it shows what the check proves, with the id small
after it. This reads verify/giga/checks_*.py with ast (no imports, no network) and keeps the
first sentence of each @check function's docstring, without the trailing source reference.

  python3 gen_check_docs.py [verify/giga dir] [out.json]
"""
from __future__ import annotations

import ast
import glob
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "../../verify/giga")
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "check_docs.json")


def first_sentence(doc: str) -> str:
    para = re.split(r"\n\s*\n", doc.strip())[0]
    s = " ".join(para.split())
    m = re.match(r"(.+?[.!?])(\s|$)", s)
    s = m.group(1) if m else s
    s = re.sub(r"\s*\((?:e2e[^)]*|L\d+[^)]*|#\d+[^)]*)\)\s*([.!?])?$", r"\1", s)  # "(e2e-deep 37)", "(L11)"
    return s[:220]


def docs(src: str) -> dict:
    out = {}
    for path in sorted(glob.glob(os.path.join(src, "*.py"))):
        try:
            tree = ast.parse(open(path).read(), path)
        except SyntaxError:
            continue
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for dec in fn.decorator_list:
                if (isinstance(dec, ast.Call) and getattr(dec.func, "id", None) == "check" and dec.args
                        and isinstance(dec.args[0], ast.Constant) and isinstance(dec.args[0].value, str)):
                    doc = ast.get_docstring(fn) or ""
                    if doc:
                        out[dec.args[0].value] = first_sentence(doc)
    return out


if __name__ == "__main__":
    if not os.path.isdir(SRC):
        sys.exit(f"no checks at {SRC}")
    d = docs(SRC)
    json.dump(d, open(OUT, "w"), indent=0, sort_keys=True, ensure_ascii=False)
    print(f"{len(d)} check descriptions -> {OUT}")
