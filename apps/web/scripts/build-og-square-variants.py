# Ten test versions of the share GIF built on the flat square mark (no 3D), for the owner to choose from.
# Each shares the lockup, the headline, the grain and the glow of scripts/build-og-gif.py; only the square's motion
# differs. Writes og-variants/og-square-01.gif ... og-square-10.gif (not served).
#
# The owner picked 10 (2026-11-30): it is public/og.gif, the master share image. --master rebuilds it.
#
#   uv run --with pillow --with numpy scripts/build-og-square-variants.py [n ...]     (from apps/web; needs ffmpeg)
#   uv run --with pillow --with numpy scripts/build-og-square-variants.py --master    public/og.gif, from variant 10
import importlib.util
import math
import os
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('og', os.path.join(HERE, 'build-og-gif.py'))
og = importlib.util.module_from_spec(spec)
spec.loader.exec_module(og)
W, H, FRAMES, FPS = og.W, og.H, og.FRAMES, og.FPS
OUT_DIR = os.path.join(og.ROOT, 'og-variants')
rng = np.random.default_rng(11)
TAU = 2 * math.pi


def outline(cx, cy, side, rot=0.0, n=2600, jitter=0.9):
    """Grains on a square's four edges: x, y and the run s along the perimeter (0..4, clockwise from top-left)."""
    s = rng.random(4 * n) * 4
    e = np.floor(s).astype(int)
    f = s - e
    h = side / 2
    ux = np.select([e == 0, e == 1, e == 2, e == 3], [-h + f * side, h + 0 * f, h - f * side, -h + 0 * f])
    uy = np.select([e == 0, e == 1, e == 2, e == 3], [-h + 0 * f, -h + f * side, h + 0 * f, h - f * side])
    c, si = math.cos(rot), math.sin(rot)
    x = cx + ux * c - uy * si + rng.normal(0, jitter, s.size)
    y = cy + ux * si + uy * c + rng.normal(0, jitter, s.size)
    return x, y, s


def finish(buf, extra=None, dust=0.6):
    glow = og.blur(buf, 2) * 0.8 + og.blur(buf, 14) * 1.2 + og.blur(buf, 55) * 2.0
    lum = buf + glow + og.dust * dust
    if extra is not None:
        lum = lum + extra
    return 1 - np.exp(-1.1 * lum)


def clear_of_text(x):
    """1 right of the headline, fading to 0 across 640..780 px, so nothing crosses the words."""
    return np.clip((x - 640) / 140, 0, 1)


def comet(s, head, period=4.0, tail=0.45):
    """Brightness of a light running along s: a sharp front and a tail fading behind it, wrapping at `period`."""
    behind = (head - s) % period
    return np.exp(-behind / tail) + np.exp(-(period - behind) / 0.03)


# 01: the cropped corner (the earlier test): a light runs up the left edge, round the corner, off along the top.
def v01(t):
    return og.square_frame(int(round(t * FRAMES)))


# 02: the cropped corner draws itself from the corner outward, holds, then fades back to the corner.
C02 = [(og.SQ_EDGES[0][0], og.SQ_EDGES[0][1], og.SQ_EDGES[0][0] - og.SQ_X), (og.SQ_EDGES[1][0], og.SQ_EDGES[1][1], og.SQ_EDGES[1][1] - og.SQ_Y)]


def v02(t):
    buf = np.zeros((H, W), np.float32)
    reach = 900 * (0.5 - 0.5 * math.cos(TAU * t))  # 0 -> 900 px -> 0, eased
    for x, y, d in C02:
        front = np.clip((reach - d) / 30, 0, 1)
        og.splat(buf, x, y, og.SQ_W * front * (0.5 + 1.2 * np.exp(-np.abs(reach - d) / 60)))
    return finish(buf, og.sq_fill * 0.6)


# 03: a whole square on the right; one light runs once round it per loop.
O03 = outline(905, 315, 330)


def v03(t):
    buf = np.zeros((H, W), np.float32)
    x, y, s = O03
    og.splat(buf, x, y, 0.4 + 1.5 * comet(s, 4 * t))
    return finish(buf)


# 04: squares ripple out from a point on the right, each fading as it grows; one is born every third of a loop.
def v04(t):
    buf = np.zeros((H, W), np.float32)
    for k in range(3):
        p = (t + k / 3) % 1
        side = 40 + 1100 * p
        x, y, _ = outline(1000, 315, side, n=int(900 + 2600 * p), jitter=0.8)
        og.splat(buf, x, y, 1.3 * (1 - p) ** 1.5 * clear_of_text(x))
    return finish(buf)


# 05: a square turns a quarter turn per loop, which maps it onto itself, so the loop has no seam.
O05 = outline(0, 0, 330)


def v05(t):
    buf = np.zeros((H, W), np.float32)
    x0, y0, _ = O05
    a = TAU / 4 * t
    c, s = math.cos(a), math.sin(a)
    og.splat(buf, 905 + x0 * c - y0 * s, 315 + x0 * s + y0 * c, np.full(x0.size, 0.9))
    return finish(buf)


# 06: a 4x3 grid of small squares; a diagonal wave lights them in turn.
G06 = []
for r in range(3):
    for c in range(4):
        cx, cy = 735 + c * 112, 203 + r * 112
        G06.append((outline(cx, cy, 84, n=700), (c + r) / 5))


def v06(t):
    buf = np.zeros((H, W), np.float32)
    for (x, y, _), phase in G06:
        d = (t - phase * 0.6) % 1
        lit = math.exp(-d / 0.12) + math.exp(-(1 - d) / 0.02)
        og.splat(buf, x, y, np.full(x.size, 0.3 + 1.4 * lit))
    return finish(buf)


# 07: one square at rest, breathing: its light swells and settles once per loop.
O07 = outline(905, 315, 330)


def v07(t):
    buf = np.zeros((H, W), np.float32)
    x, y, _ = O07
    og.splat(buf, x, y, np.full(x.size, 0.35 + 1.1 * (0.5 - 0.5 * math.cos(TAU * t))))
    return finish(buf)


# 08: two squares, one offset down and right of the other (a fork); a light runs round each, half a loop apart.
O08 = [outline(860, 270, 280), outline(950, 360, 280)]


def v08(t):
    buf = np.zeros((H, W), np.float32)
    for k, (x, y, s) in enumerate(O08):
        og.splat(buf, x, y, 0.3 + 1.4 * comet(s, 4 * ((t + k / 2) % 1)))
    return finish(buf)


# 09: the square's grains scatter into dust and gather back into the square.
O09 = outline(905, 315, 330)
SCATTER = rng.normal(0, 1, (2, O09[0].size)) * np.array([[260], [200]])


def v09(t):
    buf = np.zeros((H, W), np.float32)
    x, y, _ = O09
    spread = (0.5 - 0.5 * math.cos(TAU * t)) ** 2
    sx = x + SCATTER[0] * spread
    og.splat(buf, sx, y + SCATTER[1] * spread, (0.9 - 0.4 * spread) * clear_of_text(sx))
    return finish(buf)


# 10: the cropped corner as the solid mark: a filled square, grainy, with a sheen sweeping across it on a diagonal.
FX = rng.uniform(og.SQ_X, W, 160000)
FY = rng.uniform(og.SQ_Y, H, 160000)
FW = rng.uniform(0.04, 0.09, FX.size)


def v10(t):
    buf = np.zeros((H, W), np.float32)
    band = (FX - og.SQ_X) + (FY - og.SQ_Y)  # the diagonal coordinate inside the square
    head = -300 + 1500 * t
    sheen = np.exp(-((band - head) / 90) ** 2)
    og.splat(buf, FX, FY, FW * (1 + 6 * sheen))
    x, y = np.concatenate([og.SQ_EDGES[0][0], og.SQ_EDGES[1][0]]), np.concatenate([og.SQ_EDGES[0][1], og.SQ_EDGES[1][1]])
    og.splat(buf, x, y, np.full(x.size, 0.7))
    return finish(buf)


VARIANTS = [v01, v02, v03, v04, v05, v06, v07, v08, v09, v10]


MASTER = 10


def render(n: int, out: str | None = None) -> str:
    draw = VARIANTS[n - 1]
    text = og.text_layer()
    page = np.array(og.PAGE, np.float32)
    tmp = tempfile.mkdtemp()
    for i in range(FRAMES):
        lum = draw(i / FRAMES)[..., None]
        rgb = page + (np.array([236, 238, 246], np.float32) - page) * lum
        img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), 'RGB')
        img.paste(text, (0, 0), text)
        img.save(os.path.join(tmp, f'{i:03d}.png'))
    out = out or os.path.join(OUT_DIR, f'og-square-{n:02d}.gif')
    pal = os.path.join(tmp, 'pal.png')
    src = ['-framerate', str(FPS), '-i', os.path.join(tmp, '%03d.png')]
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *src, '-vf', 'palettegen=max_colors=32:stats_mode=full', pal], check=True)
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *src, '-i', pal, '-lavfi',
                    'paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle', '-loop', '0', out], check=True)
    return out


if __name__ == '__main__':
    if '--master' in sys.argv:
        out = render(MASTER, og.OUT)
        print(f'{out}: {os.path.getsize(out) / 1e6:.2f} MB')
        sys.exit()
    os.makedirs(OUT_DIR, exist_ok=True)
    for n in [int(a) for a in sys.argv[1:]] or range(1, 11):
        out = render(n)
        print(f'{out}: {os.path.getsize(out) / 1e6:.2f} MB')
