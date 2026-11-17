// The operator sign-in (/admin, admin-app.tsx Login). The layout's pre-paint script puts html.pt-boot-light on
// /admin for a light-scheme visitor, and the app kept it on through sign-in. The sign-in card is dark-only
// (bg-[#0a0a0a]), and html.pt-boot-light flips the zinc ramp under it: on prod (2026-11-15, Chromium with
// prefers-color-scheme: light) the page went white and the PLATINUM wordmark sat at #1f1f23 on #0a0a0a, 1.2:1.
// The dashboard gates the same class on its sign-in state; admin now does too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contrast } from '../lib/brand-kit';

const SRC = readFileSync(join(resolve(import.meta.dirname, '..'), 'app/admin/admin-app.tsx'), 'utf8');
const CARD = '#0a0a0a';
const ZINC: Record<string, string> = { '100': '#f4f4f5', '200': '#e4e4e7', '300': '#d4d4d8', '400': '#9f9fa9', '500': '#71717b', '600': '#52525c' };

test('pt-boot-light is on only while the auth probe runs or the operator is signed in', () => {
  assert.ok(SRC.includes("classList.toggle('pt-boot-light', resolvedTheme === 'light' && (validating || authed));"));
  assert.ok(SRC.includes('}, [resolvedTheme, validating, authed]);'), 'the effect re-runs when the probe settles');
  assert.ok(!SRC.includes("classList.toggle('pt-boot-light', resolvedTheme === 'light');"), 'no ungated toggle is left');
  // the probe state it reads is declared above it
  assert.ok(SRC.indexOf('const [validating, setValidating] = useState(true);') < SRC.indexOf("classList.toggle('pt-boot-light'"));
});

test('the sign-in card is the dark card, and every zinc text on it passes AA', () => {
  const at = SRC.indexOf('<div class="w-full max-w-sm border border-zinc-800 bg-[#0a0a0a]">');
  assert.ok(at > 0, 'the sign-in card is found');
  const card = SRC.slice(at, SRC.indexOf('</div>\n    </div>`;', at));
  assert.match(card, /Operator panel — staff only\./);
  const greys = [...card.matchAll(/(?<![:\w-])text-zinc-(\d00)\b/g)].map((m) => m[1]);
  assert.ok(greys.length >= 4);
  for (const g of greys) {
    const r = contrast(ZINC[g], CARD);
    assert.ok(r >= 4.5, `text-zinc-${g} on ${CARD} is ${r.toFixed(2)}:1`);
  }
});
