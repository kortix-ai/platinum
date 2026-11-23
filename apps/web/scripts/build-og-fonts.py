"""Write app/fonts/og/*.ttf: the static faces the share images (lib/og-card.tsx) draw with.

Why: next/og (Satori) reads TTF, OTF or WOFF only, and it cannot pick a weight out of a variable font. The site ships
JetBrains Mono and Inter as variable WOFF2 files. This script pins each face the cards use to one static instance
of those same files, Latin subset only, as TTF. The source and the output are the same design, so a share image and
the page it links to set type identically.

Faces (wght, opsz where the font has it):
  JetBrainsMono-Regular.ttf  wght 400            the wordmark, labels
  JetBrainsMono-Medium.ttf   wght 500            the headline (BRAND.md 6.4: hero h1 is Mono 500)
  Inter-Regular.ttf          wght 400, opsz 28   the subline
  Inter-Medium.ttf           wght 500, opsz 32   the product name in a product lockup (BRAND.md 6.2)

Run (any FontTools 4.x with brotli; the committed files were written by 4.68.0):
  uv run --with 'fonttools[woff]' python scripts/build-og-fonts.py
"""
import os
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

WEB = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONTS = os.path.join(WEB, "app", "fonts")
OUT = os.path.join(FONTS, "og")

FACES = [
    ("jetbrains-mono/JetBrainsMono-latin.woff2", {"wght": 400}, "JetBrainsMono-Regular.ttf"),
    ("jetbrains-mono/JetBrainsMono-latin.woff2", {"wght": 500}, "JetBrainsMono-Medium.ttf"),
    ("inter/Inter-latin.woff2", {"wght": 400, "opsz": 28}, "Inter-Regular.ttf"),
    ("inter/Inter-latin.woff2", {"wght": 500, "opsz": 32}, "Inter-Medium.ttf"),
]

os.makedirs(OUT, exist_ok=True)
for src, axes, name in FACES:
    font = TTFont(os.path.join(FONTS, src))
    static = instancer.instantiateVariableFont(font, axes, updateFontNames=False)
    static.flavor = None  # plain TTF: Satori parses it fastest
    path = os.path.join(OUT, name)
    static.save(path)
    print(f"{os.path.relpath(path, WEB)}  {os.path.getsize(path)} bytes")
