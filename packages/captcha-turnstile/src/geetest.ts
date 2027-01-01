// GeeTest v3 slide. The widget draws three same-size canvases: the background with the gap
// (geetest_canvas_bg), the piece on a transparent canvas at its start position (geetest_canvas_slice),
// and the untouched background (geetest_canvas_fullbg, hidden). Their difference is the gap.
import type { Page } from 'playwright-core';
import { readCanvas, cssScale } from './capture.ts';
import { alphaMask, maskBounds } from './image.ts';
import { findGapByDiff, findGapNoPiece, findGapWithPiece, dragSlider, type Gap } from './slider.ts';
import { aimPoint, rng } from './human.ts';
import type { Pointer } from './input.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface GeetestOptions {
  pointer: Pointer;
  /** diff (default, exact) | piece (template match) | bg (background only). */
  method?: 'diff' | 'piece' | 'bg';
  /** Drags to try before giving up. Default 2. */
  attempts?: number;
  seed?: number;
  log?: (m: string) => void;
}

export interface GeetestResult { ok: boolean; attempts: Array<{ gap: Gap; pieceX: number; dragPx: number; ok: boolean }>; }

/** Opens the GeeTest v3 popup (clicking the radar button when shown) and solves the slide. */
export async function solveGeetest3(page: Page, o: GeetestOptions): Promise<GeetestResult> {
  const r = rng(o.seed);
  const out: GeetestResult = { ok: false, attempts: [] };
  const bgC = page.locator('canvas.geetest_canvas_bg');
  if (!(await bgC.isVisible().catch(() => false))) {
    const radar = page.locator('.geetest_radar_tip');
    await radar.waitFor({ timeout: 20_000 });
    const rb = (await radar.boundingBox())!;
    await o.pointer.moveTo(aimPoint({ ...rb, width: rb.width * 0.5 }, r));
    await sleep(150 + r() * 250);
    await o.pointer.click();
    await bgC.waitFor({ timeout: 10_000 });
  }
  await sleep(1500 + r() * 1000); // the popup animates in; a drag started mid-animation can miss the handle
  for (let i = 0; i < (o.attempts ?? 2); i++) {
    const bg = await readCanvas(bgC), slice = await readCanvas(page.locator('canvas.geetest_canvas_slice'));
    const pb = maskBounds(alphaMask(slice), 0.5);
    if (!pb) throw new Error('GeeTest piece not drawn');
    let gap: Gap;
    const method = o.method ?? 'diff';
    if (method === 'diff') gap = findGapByDiff(await readCanvas(page.locator('canvas.geetest_canvas_fullbg')), bg, { minX: pb.x + pb.width });
    else if (method === 'piece') { const g = findGapWithPiece(bg, slice, { yRange: [pb.y - 2, pb.y + 2], minX: pb.x + pb.width }); gap = { ...g, x: g.x + pb.x }; }
    else gap = findGapNoPiece(bg, pb.width, { band: [pb.y, pb.y + pb.height], minX: pb.x + pb.width });
    const dragPx = (gap.x - pb.x) * (await cssScale(bgC, bg.width));
    const handle = await page.locator('.geetest_slider_button').boundingBox();
    if (!handle) throw new Error('GeeTest slider handle not visible');
    o.log?.(`gap ${gap.x} (score ${gap.score.toFixed(2)}), piece ${pb.x}, drag ${dragPx.toFixed(1)} css px`);
    await dragSlider(o.pointer, handle, dragPx, o.seed);
    await sleep(2500);
    const ok = await page.evaluate(() => /radar_success/.test(document.querySelector('.geetest_holder')?.className ?? '')).catch(() => false);
    out.attempts.push({ gap, pieceX: pb.x, dragPx, ok });
    if (ok) { out.ok = true; break; }
    await sleep(2000);
    if (!(await bgC.isVisible().catch(() => false))) break;
  }
  return out;
}
