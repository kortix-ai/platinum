# Derive a hoodie BACK blank from the CC0 front blank: the hood's face
# opening and the kangaroo pocket become plain fleece (inpainted shading +
# fleece grain sampled from a clean torso patch), and the hood gets a centre
# seam, so it reads as a hood seen from behind.
import sys
import numpy as np, cv2
src, out = sys.argv[1], sys.argv[2]
im = cv2.imread(src).astype(np.float32)
h, w = im.shape[:2]
mask = np.zeros((h, w), np.uint8)
hood = np.array([[540, 100], [640, 130], [730, 220], [740, 330], [730, 445], [640, 470], [610, 505], [470, 505], [440, 470], [340, 445], [330, 330], [345, 220], [440, 130]], np.int32)
pocket = np.array([[420, 938], [682, 938], [708, 1263], [392, 1263]], np.int32)
cv2.fillPoly(mask, [hood, pocket], 255)
# the garment's silhouette: fills stay inside it
lum = im.mean(2)
garment = (lum < 140).astype(np.uint8) * 255
garment = cv2.morphologyEx(garment, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
mask = cv2.bitwise_and(mask, cv2.erode(garment, np.ones((9, 9), np.uint8)))
# a garment-only image: the backdrop replaced by garment colour, so no
# shading is borrowed from the light card behind it
G = cv2.inpaint(np.clip(im, 0, 255).astype(np.uint8), 255 - garment, 9, cv2.INPAINT_TELEA).astype(np.float32)
# low frequencies: inpaint a blurred copy, so the fill carries the garment's shading
low = cv2.GaussianBlur(G, (0, 0), 9)
low_in = cv2.inpaint(np.clip(low, 0, 255).astype(np.uint8), mask, 25, cv2.INPAINT_TELEA).astype(np.float32)
low_in = cv2.GaussianBlur(low_in, (0, 0), 14)
# high frequencies: fleece grain from a clean torso patch, tiled with offsets
donor = im[600:860, 300:560]
dlow = cv2.GaussianBlur(donor, (0, 0), 3)
grain = donor - dlow
gh, gw = grain.shape[:2]
tex = np.zeros_like(im)
rng = np.random.default_rng(7)
for y in range(0, h, gh // 2):
    for x in range(0, w, gw // 2):
        oy, ox = rng.integers(0, gh // 2), rng.integers(0, gw // 2)
        patch = np.roll(np.roll(grain, oy, 0), ox, 1)[: gh // 2, : gw // 2]
        ph, pw = min(patch.shape[0], h - y), min(patch.shape[1], w - x)
        tex[y:y + ph, x:x + pw] = patch[:ph, :pw]
fill = low_in + tex * 1.1
# the hood, shaded as a volume from its own silhouette: the torso's fleece
# colour, lit from above, falling off toward the hood's outline
hoodm = np.zeros((h, w), np.uint8); cv2.fillPoly(hoodm, [hood], 1)
sil = (hoodm & (garment > 0)).astype(np.uint8)
dist = cv2.distanceTransform(sil, cv2.DIST_L2, 5)
torso = cv2.GaussianBlur(G, (0, 0), 25)[700, 550]
yy = np.mgrid[0:h, 0:w][0].astype(np.float32)
light = 1.06 - 0.12 * np.clip((yy - 120) / 380, 0, 1)
fall = 0.7 + 0.3 * np.clip(dist / 55, 0, 1) ** 0.6
hood_fill = torso[None, None, :] * (light * fall)[..., None] + tex * 1.1
fill = np.where(sil[..., None] > 0, hood_fill, fill)
# where the hood lies on the shoulders it casts a soft fold shadow
outside = cv2.distanceTransform((1 - sil).astype(np.uint8), cv2.DIST_L2, 5)
below = (yy > 400) & (garment > 0) & (sil == 0)
shade = np.where(below, 1 - 0.32 * np.exp(-outside / 12), 1.0).astype(np.float32)
for y in range(128, 470):
    t = (y - 128) / 342
    x = 540 + 4 * np.sin(t * 3.0)
    for dx, k in ((-1, 0.78), (0, 0.66), (1, 0.78), (3, 1.08), (4, 1.05)):
        xi = int(round(x + dx))
        fill[y, xi] *= k
# feather the mask edge
soft = cv2.GaussianBlur(mask.astype(np.float32) / 255, (0, 0), 3.5)[..., None]
res = (im * (1 - soft) + fill * soft) * shade[..., None]
cv2.imwrite(out, np.clip(res, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 92])
print('ok', out)
