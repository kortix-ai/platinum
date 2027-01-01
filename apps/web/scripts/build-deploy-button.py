"""Writes public/button.svg, the "Deploy to Platinum" README badge (platinum.dev/button.svg).

    python3 -m pip install fonttools brotli        # once
    python3 apps/web/scripts/build-deploy-button.py

One badge for GitHub's light and dark themes: the dark page fill with the control border (#777780, BRAND.md 6.3),
so its edge shows on a dark README and the whole button on a light one. The mark is the solid square in paper
#fafafb, then the label in Obel Mono 400 at 13 px, the site's button face, outlined to paths from the committed
app/fonts/obel-mono/ObelMono-latin.woff2: GitHub shows a README image without its fonts. Square corners, no
shadow, no gradient (BRAND.md 6.1). 32 px tall, as other deploy buttons are.
"""
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

WEB = Path(__file__).resolve().parent.parent
LABEL, SIZE, H, PAD, MARK, GAP = "Deploy to Platinum", 13, 32, 12, 12, 10
PAGE, EDGE, PAPER, INK = "#0a0a0c", "#777780", "#fafafb", "#f4f4f7"

font = TTFont(WEB / "app/fonts/obel-mono/ObelMono-latin.woff2")
if "fvar" in font:
    font = instantiateVariableFont(font, {"wght": 400})
glyphs, cmap, upem = font.getGlyphSet(), font.getBestCmap(), font["head"].unitsPerEm
scale = SIZE / upem
cap = font["OS/2"].sCapHeight * scale
x0 = PAD + MARK + GAP
baseline = (H + cap) / 2

# Two decimals: a hundredth of a pixel, at any size GitHub draws it.
pen, x = SVGPathPen(glyphs, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip(".")), 0.0
for ch in LABEL:
    g = glyphs[cmap[ord(ch)]]
    # font units, y up → px, y down, at this glyph's pen position
    g.draw(TransformPen(pen, (scale, 0, 0, -scale, x0 + x, baseline)))
    x += g.width * scale
W = round(x0 + x + PAD)

svg = (
    f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" role="img" aria-label="{LABEL}">'
    f"<title>{LABEL}</title>"
    f'<rect x="0.5" y="0.5" width="{W - 1}" height="{H - 1}" fill="{PAGE}" stroke="{EDGE}"/>'
    f'<rect x="{PAD}" y="{(H - MARK) // 2}" width="{MARK}" height="{MARK}" fill="{PAPER}"/>'
    f'<path fill="{INK}" d="{pen.getCommands()}"/>'
    "</svg>\n"
)
(WEB / "public/button.svg").write_text(svg)
print(f"public/button.svg {W}x{H}, {len(svg)} bytes")
