# Builds public/brand/supply/blanks/hoodie-zip-front-studio.jpg, the full-zip
# hoodie front, from the two CC0 hoodie blanks (see blanks/LICENSES.md):
#   - the body below the neck comes from hoodie-back-studio.jpg (no kangaroo
#     pocket), the hood opening from hoodie-front-studio.jpg;
#   - a metal zip, its tape and placket stitching, split-pocket welts and two
#     drawstrings are drawn on, each multiplied by the fleece's own shading so
#     the folds and wash show through.
#
#   python3 -I scripts/make-zip-hoodie.py public/brand/supply/blanks
#
# Needs numpy, Pillow and scipy. Same pixel geometry as the source blanks, so
# frame.ts and the print quads in products.ts apply unchanged.

import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import gaussian_filter

D = sys.argv[1]
front = np.asarray(Image.open(f'{D}/hoodie-front-studio.jpg').convert('RGB')).astype(np.float32)
back = np.asarray(Image.open(f'{D}/hoodie-back-studio.jpg').convert('RGB')).astype(np.float32)
H, W, _ = front.shape
CX = 549          # centre front
TOP, HEM = 446, 1300

# 1. body from the back blank below the hood opening, feathered in
yy, xx = np.mgrid[0:H, 0:W]
m = np.clip((yy - 560) / 90.0, 0, 1) * np.clip(1 - np.abs(xx - CX) / 330.0, 0, 1) ** 0.5
m = gaussian_filter(m, 18)[..., None]
img = front * (1 - m) + back * m

# fleece luminance (for shading drawn parts like the cloth around them)
lum = img.mean(axis=2)
shade = gaussian_filter(lum, 6) / max(1.0, gaussian_filter(lum, 60).mean())
shade = np.clip(shade, 0.55, 1.35)[..., None]

def paint(layer_rgba, img, k=1.0):
    a = layer_rgba[..., 3:4] / 255.0 * k
    col = layer_rgba[..., :3].astype(np.float32) * shade
    return img * (1 - a) + col * a

def canvas():
    return Image.new('RGBA', (W, H), (0, 0, 0, 0))

# 2. placket shadow: the two fronts meet and sink a little at the zip
sh = np.zeros((H, W), np.float32)
band = (np.abs(xx - CX) < 26) & (yy > TOP) & (yy < HEM)
sh[band] = 1.0
sh = gaussian_filter(sh, 9) * 0.45
img = img * (1 - sh[..., None])

# 3. zip tape, teeth, stitching
L = canvas(); d = ImageDraw.Draw(L)
wob = lambda y: 2.2 * np.sin(y / 97.0) + 1.3 * np.sin(y / 31.0 + 1.7)            # the zip follows the cloth
for y in range(TOP, HEM):
    c = CX + wob(y)
    d.line([c - 7, y, c + 7, y], fill=(30, 30, 35, 255))                        # tape
for y in range(TOP + 4, HEM - 2, 4):                                             # teeth, interleaved
    c = CX + wob(y)
    off = -1 if (y // 4) % 2 else 1
    x0 = c - 4 + off
    d.rectangle([x0, y, x0 + 7, y + 1], fill=(64, 64, 70, 255))
    d.point([(x0 + 2, y), (x0 + 4, y)], fill=(104, 104, 112, 255))
for s in (-1, 1):                                                                # stitch lines
    for y in range(TOP + 10, HEM - 6, 8):
        x = CX + wob(y) + s * 14
        d.line([x, y, x, y + 4], fill=(20, 20, 25, 160), width=1)
L = L.filter(ImageFilter.GaussianBlur(0.5))
img = paint(np.asarray(L).astype(np.float32), img)

# 4. slider + pull at the top of the zip
L = canvas(); d = ImageDraw.Draw(L)
sy = TOP + 18
d.rounded_rectangle([CX - 8, sy, CX + 8, sy + 22], 3, fill=(74, 74, 80, 255))
d.line([CX - 7, sy + 1, CX + 7, sy + 1], fill=(130, 130, 138, 255))
d.rounded_rectangle([CX - 5, sy + 18, CX + 5, sy + 60], 3, fill=(64, 64, 70, 255))
d.line([CX - 4, sy + 20, CX - 4, sy + 56], fill=(112, 112, 120, 255))
d.rectangle([CX - 2, sy + 30, CX + 2, sy + 52], fill=(30, 30, 34, 255))
L = L.filter(ImageFilter.GaussianBlur(0.6))
img = paint(np.asarray(L).astype(np.float32), img)

# 5. split pocket welts (one each side of the zip)
L = canvas(); d = ImageDraw.Draw(L)
for s in (-1, 1):
    a = (CX + s * 70, 880); b = (CX + s * 118, 1110)
    d.line([a, b], fill=(10, 10, 14, 150), width=7)
    d.line([(a[0] + s * 5, a[1]), (b[0] + s * 5, b[1])], fill=(110, 112, 124, 70), width=3)
L = L.filter(ImageFilter.GaussianBlur(2.2))
img = paint(np.asarray(L).astype(np.float32), img)

# 6. drawstrings from the hood eyelets
L = canvas(); d = ImageDraw.Draw(L)
for s, sway in ((-1, -10), (1, 14)):
    ex = CX + s * 34
    pts = [(ex + sway * (t ** 2) + s * 3 * t, 452 + t * 230) for t in np.linspace(0, 1, 40)]
    d.ellipse([ex - 7, 444, ex + 7, 458], fill=(78, 78, 86, 255))                  # eyelet
    d.line(pts, fill=(40, 42, 52, 255), width=12, joint='curve')
    d.line([(x - 3, y) for x, y in pts], fill=(78, 80, 94, 120), width=3, joint='curve')
    tx, ty = pts[-1]
    d.rounded_rectangle([tx - 6, ty - 2, tx + 6, ty + 24], 4, fill=(66, 66, 72, 255))  # aglet
    d.line([tx - 3, ty + 1, tx - 3, ty + 21], fill=(110, 110, 118, 255))
L = L.filter(ImageFilter.GaussianBlur(0.7))
# cords cast a soft shadow on the fleece
shadow = np.asarray(L)[..., 3].astype(np.float32) / 255.0
shadow = np.roll(gaussian_filter(shadow, 5), (6, 4), axis=(0, 1)) * 0.35
img = img * (1 - shadow[..., None])
img = paint(np.asarray(L).astype(np.float32), img)

out = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))
out.save(f'{D}/hoodie-zip-front-studio.jpg', quality=88, optimize=True, progressive=True)
Image.open(f'{D}/hoodie-front-studio.bg.png').save(f'{D}/hoodie-zip-front-studio.bg.png')
print('ok', out.size)
