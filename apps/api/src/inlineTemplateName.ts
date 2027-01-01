import { createHash } from 'node:crypto';

/** Keep existing home-region cache names byte-for-byte. A second region must
 * build its own image instead of adopting an inaccessible home-region image.
 */
export function inlineTemplateName(hash: string, region: string | null, homeRegion: string): string {
  const base = `inline-${hash}`;
  if (!region || region === homeRegion) return base;
  return `${base}-${createHash('sha256').update(region).digest('hex').slice(0, 8)}`;
}
