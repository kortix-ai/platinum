"""Write app/fonts/obel-mono/ObelMono-<script>.woff2: the site's monospace face, one file per script.

Source: ObelMono-VF.woff2 from the Obel Mono release (https://typographic.systems/obel-mono, SIL OFL 1.1).
The weight axis is cut to 300-600, the weights the site uses. Each file is then subset to the unicode-range its
localFont() call in app/fonts/obel-mono.ts declares, keeping the variable outlines and the default OpenType features
plus tnum, zero, case, frac, sups and subs. The script prints each file's size and sha256 for that module's header,
which test/self-hosted-fonts.test.ts checks.

Run (FontTools 4.x with brotli):
  uv run --with 'fonttools[woff]' python scripts/build-obel-subsets.py /path/to/ObelMono-VF.woff2
"""
import hashlib
import io
import os
import re
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

WEB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODULE = os.path.join(WEB, "app", "fonts", "obel-mono.ts")
OUT = os.path.join(WEB, "app", "fonts", "obel-mono")
FEATURES = subset.Options().layout_features + ["tnum", "zero", "case", "frac", "sups", "subs"]


def codepoints(ranges):
    out = []
    for part in ranges.split(","):
        part = part.strip()[2:]
        if "-" in part:
            a, b = part.split("-")
            out.extend(range(int(a, 16), int(b, 16) + 1))
        else:
            out.append(int(part, 16))
    return out


def main(source):
    faces = re.findall(r"src: './obel-mono/ObelMono-([a-z-]+)\.woff2'.*?unicode-range', value: '([^']+)'",
                       open(MODULE).read(), re.S)
    for script, ranges in faces:
        cut = instancer.instantiateVariableFont(TTFont(source), {"wght": (300, 400, 600)})
        buf = io.BytesIO()
        cut.save(buf)  # reload: subsetting the in-memory instance trips on stale glyph names
        buf.seek(0)
        font = TTFont(buf)
        opts = subset.Options()
        opts.flavor = "woff2"
        opts.layout_features = FEATURES
        opts.name_IDs = ["*"]
        opts.notdef_outline = True
        sub = subset.Subsetter(opts)
        sub.populate(unicodes=codepoints(ranges))
        sub.subset(font)
        font.flavor = "woff2"
        path = os.path.join(OUT, f"ObelMono-{script}.woff2")
        font.save(path)
        data = open(path, "rb").read()
        print(f"// file    ObelMono-{script}.woff2  {len(data)} bytes  sha256 {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main(sys.argv[1])
