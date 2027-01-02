# The cube version of the animated share image, and the helpers (grain, glow, lockup, headline) every version uses.
# public/og.gif itself is the flat-square variant 10, picked by the owner on 2026-11-30: rebuild it with
# scripts/build-og-square-variants.py --master. This script writes the cube to og-variants/og-cube.gif.
#
# The Platinum cube, drawn in fine grainy light, turns on the right; the lockup and the master headline sit on the left
# in Inter (no mono on share images, and no subline: owner call 2026-11-30). The turn is 90 degrees about the vertical
# axis, which maps the cube onto itself, so the loop has no seam. Only the cube moves: the text and the dust are the
# same in every frame, and the grains are fixed on the cube, which keeps the GIF clean and small. Frame 0 is the still that previews show when they do not animate (X, LinkedIn, Slack).
#
#   uv run --with pillow --with numpy scripts/build-og-gif.py             (from apps/web; needs ffmpeg)
#   uv run --with pillow --with numpy scripts/build-og-gif.py --square    the test variant, og-variants/og-square.gif
#
# --square: the flat mark instead of the cube. A big square outline sits bottom right, cut by the frame so only its
# top-left corner shows: its left half and top 60% are in frame, its right and bottom edges are off it. A light runs
# up the left edge, round the corner and off along the top, once per loop.
import math
import os
import shutil
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONTS = os.path.join(ROOT, 'app/fonts/og')
OUT = os.path.join(ROOT, 'public/og.gif')  # the master; written by build-og-square-variants.py --master
CUBE_OUT = os.path.join(ROOT, 'og-variants/og-cube.gif')

W, H = 1200, 630
FRAMES = 40
FPS = 14
MARGIN = 64

PAGE = (10, 10, 12)
HEADING = (244, 244, 247)

# Keep in step with lib/og-copy.ts (OG_HEADLINE).
HEADLINE = ['The AI cloud you', 'can run yourself.']

CX, CY, R = 905, 315, 128  # the art's centre and scale
FOCAL = 6.0

rng = np.random.default_rng(7)

# A cube, half size 1.
V = np.array([[x, y, z] for x in (-1, 1) for y in (-1, 1) for z in (-1, 1)], float)
EDGES = [(a, b) for a in range(8) for b in range(a + 1, 8) if np.abs(V[a] - V[b]).sum() == 2]
FACES = [(axis, sign) for axis in range(3) for sign in (-1, 1)]  # the face where coordinate `axis` equals `sign`

# The grains are fixed on the cube, so they ride with it instead of boiling from frame to frame.
EDGE_N = 3200
edge_pts = []
for a, b in EDGES:
    t = rng.random(EDGE_N)
    edge_pts.append(V[a][None] * (1 - t[:, None]) + V[b][None] * t[:, None] + rng.normal(0, 0.004, (EDGE_N, 3)))
edge_pts = np.concatenate(edge_pts)
edge_w = rng.uniform(0.6, 1.0, len(edge_pts))

FACE_N = 7000
face_pts, face_ids = [], []
for i, (axis, sign) in enumerate(FACES):
    p = rng.uniform(-1, 1, (FACE_N, 3))
    p[:, axis] = sign
    face_pts.append(p)
    face_ids.append(np.full(FACE_N, i))
face_pts = np.concatenate(face_pts)
face_ids = np.concatenate(face_ids)
face_grain = rng.uniform(0.8, 1.0, len(face_pts))

# Dust: a still field of faint grains, densest around the art.
DUST_N = 9000
dx = rng.normal(CX, 230, DUST_N)
dy = rng.normal(CY, 180, DUST_N)
dust = np.zeros((H, W), np.float32)
ok = (dx >= 0) & (dx < W) & (dy >= 0) & (dy < H)
np.add.at(dust, (dy[ok].astype(int), dx[ok].astype(int)), rng.uniform(0.02, 0.09, ok.sum()).astype(np.float32))


def rot(t: float) -> np.ndarray:
    a = math.pi / 2 * t + math.pi / 4  # 90 degrees per loop, starting corner-on
    ry = np.array([[math.cos(a), 0, math.sin(a)], [0, 1, 0], [-math.sin(a), 0, math.cos(a)]])
    tilt = 0.52  # looking down on the top face
    rx = np.array([[1, 0, 0], [0, math.cos(tilt), -math.sin(tilt)], [0, math.sin(tilt), math.cos(tilt)]])
    return rx @ ry


def project(p: np.ndarray):
    z = p[:, 2]
    s = FOCAL / (FOCAL - z)
    return CX + p[:, 0] * R * s, CY - p[:, 1] * R * s, z


def splat(buf, x, y, w):
    ok = (x >= 0) & (x < W - 1) & (y >= 0) & (y < H - 1)
    np.add.at(buf, (y[ok].astype(int), x[ok].astype(int)), w[ok].astype(np.float32))


def _box(a: np.ndarray, r: int, axis: int) -> np.ndarray:
    pad = [(0, 0), (0, 0)]
    pad[axis] = (r + 1, r)
    c = np.cumsum(np.pad(a, pad), axis=axis, dtype=np.float64)
    hi = np.take(c, np.arange(2 * r + 1, c.shape[axis]), axis=axis)
    lo = np.take(c, np.arange(0, c.shape[axis] - 2 * r - 1), axis=axis)
    return ((hi - lo) / (2 * r + 1)).astype(np.float32)


def blur(a: np.ndarray, r: float) -> np.ndarray:
    """A float Gaussian (three box passes a side): no 8-bit steps, so the glow never bands."""
    k = max(1, int(round(r * 0.87)))
    for axis in (0, 1):
        for _ in range(3):
            a = _box(a, k, axis)
    return a


def frame(i: int) -> np.ndarray:
    t = i / FRAMES
    m = rot(t)
    buf = np.zeros((H, W), np.float32)

    # Faces: each a faint veil of grain, lit from the upper left; the hidden ones barely show through.
    light = np.array([-0.45, 0.8, 0.4])
    light /= np.linalg.norm(light)
    face_w = np.zeros(len(FACES))
    for k, (axis, sign) in enumerate(FACES):
        n = m[:, axis] * sign
        face_w[k] = 0.05 + 0.22 * max(0.0, float(np.dot(n, light))) if n[2] > 0 else 0.015
    x, y, _ = project(face_pts @ m.T)
    splat(buf, x, y, face_w[face_ids] * face_grain)

    # Edges: the front ones bright and fine, the back ones dimmer, seen through the glass.
    x, y, z = project(edge_pts @ m.T)
    splat(buf, x, y, edge_w * (0.15 + 0.85 * np.clip((z + 1.3) / 2.6, 0, 1)))

    glow = blur(buf, 2) * 0.8 + blur(buf, 14) * 1.2 + blur(buf, 55) * 2.0
    lum = buf + glow + dust
    return 1 - np.exp(-1.1 * lum)


SQ = 820  # the square's side
SQ_X, SQ_Y = W - SQ * 0.5, H - SQ * 0.6  # its top-left corner: half its width and 60% of its height in frame
SQ_N = 9000
_t = rng.random((4, SQ_N))
_j = rng.normal(0, 0.9, (4, SQ_N))
SQ_EDGES = [  # top, left, right, bottom: x, y of each grain
    (SQ_X + _t[0] * SQ, SQ_Y + _j[0]),
    (SQ_X + _j[1], SQ_Y + _t[1] * SQ),
    (SQ_X + SQ + _j[2], SQ_Y + _t[2] * SQ),
    (SQ_X + _t[3] * SQ, SQ_Y + SQ + _j[3]),
]
SQ_W = rng.uniform(0.6, 1.0, SQ_N)
_fx, _fy = rng.uniform(SQ_X, W, 30000), rng.uniform(SQ_Y, H, 30000)
sq_fill = np.zeros((H, W), np.float32)
np.add.at(sq_fill, (_fy.astype(int), _fx.astype(int)), rng.uniform(0.02, 0.05, 30000).astype(np.float32))
# The run of the light: up the visible left edge, round the corner, along the visible top, and on off the frame.
LEFT_IN, TOP_IN = H - SQ_Y, W - SQ_X


def square_frame(i: int) -> np.ndarray:
    t = i / FRAMES
    buf = np.zeros((H, W), np.float32)
    path_len = LEFT_IN + TOP_IN
    head = -200 + (path_len + 500) * t  # starts below the frame, ends past its right edge
    for k, (x, y) in enumerate(SQ_EDGES[:2]):
        # Distance along the run: the left edge counts up from the frame's bottom, the top edge on from the corner.
        along = (H - y) if k == 1 else LEFT_IN + (x - SQ_X)
        behind = head - along
        light = np.where(behind >= 0, np.exp(-behind / 260), np.exp(behind / 18))
        splat(buf, x, y, SQ_W * (0.45 + 1.6 * light))
    glow = blur(buf, 2) * 0.8 + blur(buf, 14) * 1.2 + blur(buf, 55) * 2.0
    return 1 - np.exp(-1.1 * (buf + glow + sq_fill + dust * 0.6))


def text_layer() -> Image.Image:
    medium = lambda s: ImageFont.truetype(os.path.join(FONTS, 'Inter-Medium.ttf'), s)
    img = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Lockup: the solid square and the wordmark, both in the heading tone.
    u = 30
    d.rectangle([MARGIN, MARGIN, MARGIN + u - 1, MARGIN + u - 1], fill=HEADING)
    f = medium(32)
    d.text((MARGIN + u + 18, MARGIN + u / 2), 'Platinum', font=f, fill=HEADING, anchor='lm')

    # The headline alone, on the bottom margin.
    f = medium(76)
    lh = 86
    y = H - MARGIN - lh * len(HEADLINE) + 10
    for line in HEADLINE:
        d.text((MARGIN, y), line, font=f, fill=HEADING)
        y += lh
    return img


def main() -> None:
    square = '--square' in sys.argv
    out = os.path.join(ROOT, 'og-variants', 'og-square.gif' if square else 'og-cube.gif')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    draw = square_frame if square else frame
    if not shutil.which('ffmpeg'):
        sys.exit('build-og-gif: needs ffmpeg')
    text = text_layer()
    page = np.array(PAGE, np.float32)
    tmp = tempfile.mkdtemp()
    for i in range(FRAMES):
        lum = draw(i)[..., None]
        rgb = page + (np.array([236, 238, 246], np.float32) - page) * lum
        img = Image.fromarray(np.clip(rgb, 0, 255).astype(np.uint8), 'RGB')
        img.paste(text, (0, 0), text)
        img.save(os.path.join(tmp, f'{i:03d}.png'))
        print(f'frame {i + 1}/{FRAMES}', end='\r')
    print()
    pal = os.path.join(tmp, 'pal.png')
    src = ['-framerate', str(FPS), '-i', os.path.join(tmp, '%03d.png')]
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *src, '-vf', 'palettegen=max_colors=32:stats_mode=full', pal], check=True)
    subprocess.run([
        'ffmpeg', '-v', 'error', '-y', *src, '-i', pal,
        '-lavfi', 'paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle',
        '-loop', '0', out,
    ], check=True)
    shutil.copy(os.path.join(tmp, '000.png'), os.path.join(tmp, 'still.png'))
    print(f'{out}: {os.path.getsize(out) / 1e6:.2f} MB, frames in {tmp}')


if __name__ == '__main__':
    main()
