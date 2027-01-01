// Getting a puzzle's pixels out of the page.
import type { Locator } from 'playwright-core';
import { decodePng, type Rgba } from './image.ts';

/** A <canvas>'s own pixels, alpha included (toDataURL). Fails on a canvas tainted by cross-origin images. */
export async function readCanvas(canvas: Locator): Promise<Rgba> {
  const url = await canvas.evaluate((c) => (c as HTMLCanvasElement).toDataURL('image/png'));
  return decodePng(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
}

/** What an element looks like on screen (composited, no alpha), at CSS px * device pixel ratio. */
export async function readElement(el: Locator): Promise<Rgba> {
  return decodePng(await el.screenshot({ type: 'png' }));
}

/** CSS px per image px for an element showing an image of `imageWidth` px. */
export async function cssScale(el: Locator, imageWidth: number): Promise<number> {
  const box = await el.boundingBox();
  if (!box) throw new Error('element not visible');
  return box.width / imageWidth;
}
