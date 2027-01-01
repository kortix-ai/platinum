// The guest files and fingerprint draws of THIS checkout, for the camouflage matrix's swap phases
// (matrix.ts). Run under bun: image.ts minifies with Bun.Transpiler. matrix.ts (node) spawns it.
//
//   bun verify/stealth/guest-files.ts files <out.json>
//       per kind (headless, headful): stealth.cjs, cdp-proxy.js, and each switch list the bundle has
//       (chromium.flags, chromium-camo3.flags, chromium-camo4.flags ...), as the supervisor writes them
//   bun verify/stealth/guest-files.ts draw <seed> <platform> <timezone> <fullVersion> <camo>
//       the fingerprint this checkout draws for that browser, camo = 0 (off) or a wave number

import { writeFileSync } from 'node:fs';
import { BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR, guestFiles } from '../../apps/api/src/browsers/image.ts';
import { fingerprintFor } from '../../apps/api/src/browsers/fingerprint.ts';

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'files') {
  const pick = (s: string) => {
    const f = guestFiles(s);
    const out: Record<string, string> = { 'stealth.cjs': f['stealth.cjs'], 'cdp-proxy.js': f['cdp-proxy.js'] };
    for (const k of Object.keys(f)) if (/^chromium(-camo\d+)?\.flags$/.test(k)) out[k] = f[k];
    return out;
  };
  writeFileSync(a[0], JSON.stringify({ headless: pick(BROWSER_SUPERVISOR), headful: pick(HEADFUL_SUPERVISOR) }));
} else if (cmd === 'draw') {
  const [seed, platform, timezone, version, camo] = a;
  // fingerprintFor's last argument: wave 3's draw (waves 3 and 4 draw the same machine), or main's.
  const level = Number(camo) || 0;
  process.stdout.write(JSON.stringify(fingerprintFor(seed, { country: 'US', platform: platform as any, timezone }, version, level >= 3)));
} else {
  console.error('usage: guest-files.ts files <out.json> | draw <seed> <platform> <tz> <version> <camo>');
  process.exit(2);
}
