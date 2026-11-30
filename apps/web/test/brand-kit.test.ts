// /design-system and the brand kit behind it (lib/brand-kit.ts, public/brand/*, the right-click brand menu).
// The page promises downloads and states values; these tests hold it to both: every file it offers exists at
// the size it says, the zip carries every logo file byte for byte, the generated manifest matches the disk,
// and the colour scale is the cascade landing.css really applies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  GROUNDS, KIT_ZIP, LOGOS, RENDERS, SCALE_ROLES, CODE_ROLES, TEXT_CONTRAST, VIOLET_FIELD, WALLPAPERS, contrast, hexOf,
  parseLandingTokens, parseMetal, textContrast,
} from '../lib/brand-kit';
import { BRAND_BYTES, BRAND_SVG } from '../lib/brand-files.generated';
import { STILLS } from '../app/_landing/journey/bands';

const WEB = resolve(import.meta.dirname, '..');
const pub = (href: string) => join(WEB, 'public', href);
const src = (p: string) => readFileSync(join(WEB, p), 'utf8');

/** Pixel size of a PNG (IHDR) or a baseline/progressive JPEG (SOF0/SOF2). */
function dims(file: string): [number, number] {
  const b = readFileSync(file);
  if (b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  assert.equal(b.readUInt16BE(0), 0xffd8, `${file} is neither PNG nor JPEG`);
  for (let i = 2; i < b.length;) {
    const marker = b.readUInt16BE(i), len = b.readUInt16BE(i + 2);
    if (marker === 0xffc0 || marker === 0xffc2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    i += 2 + len;
  }
  throw new Error(`${file}: no SOF marker`);
}

/** name -> uncompressed bytes, from the zip's central directory. */
function unzip(file: string): Map<string, Buffer> {
  const b = readFileSync(file);
  const end = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20), nlen = b.readUInt16LE(p + 28);
    const xlen = b.readUInt16LE(p + 30), clen = b.readUInt16LE(p + 32), local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nlen);
    const data = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(data, data + csize);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

test('every logo file the page offers exists, PNGs at the stated size', () => {
  for (const l of LOGOS) {
    assert.ok(existsSync(pub(l.svg)), l.svg);
    for (const p of l.png) assert.deepEqual(dims(pub(p.href)), [p.w, p.h], p.href);
  }
});

test('every wallpaper and its preview exists; the download is the stated size', () => {
  for (const w of WALLPAPERS) {
    for (const f of w.files) {
      assert.deepEqual(dims(pub(f.href)), [f.w, f.h], f.href);
      const [pw, ph] = dims(pub(f.preview));
      assert.ok(Math.abs(pw / ph - f.w / f.h) < 0.01, `${f.preview} is the same composition as ${f.href}`);
    }
  }
  for (const g of Object.values(GROUNDS)) assert.ok(existsSync(pub(g)), g);
});

test('every 3D render and its preview exists at the stated size, one per still in bands.ts', () => {
  assert.deepEqual(RENDERS.map((r) => r.id), STILLS.map((s) => s.id));
  for (const r of RENDERS) {
    assert.deepEqual(dims(pub(r.href)), [r.w, r.h], r.href);
    assert.deepEqual(dims(pub(r.preview)), [1200, 750], r.preview);
    assert.ok(BRAND_BYTES[r.href] > 50_000, `${r.href} is in the manifest`);
  }
  assert.deepEqual(RENDERS.filter((r) => r.darkOnly).map((r) => r.id), ['launch'], 'only the sign-in scene is dark in both themes');
});

test('the logo kit zip carries README.txt and every logo file, byte for byte', () => {
  const zip = unzip(pub(KIT_ZIP));
  assert.ok(zip.get('platinum-brand/README.txt')?.toString().includes('platinum.dev/design-system'));
  const files = LOGOS.flatMap((l) => [l.svg, ...l.png.map((p) => p.href)]);
  for (const href of files) {
    const name = href.split('/').pop()!;
    const entry = [...zip.entries()].find(([k]) => k.endsWith(`/${name}`));
    assert.ok(entry, `${name} is in the zip`);
    assert.ok(entry![1].equals(readFileSync(pub(href))), `${name} in the zip equals public${href}`);
  }
  assert.equal(zip.size, files.length + 1, 'nothing else in the zip');
});

test('the generated manifest matches public/brand: sizes and SVG markup', () => {
  const onDisk: Record<string, number> = {};
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else onDisk[p.slice(join(WEB, 'public').length)] = statSync(p).size;
    }
  };
  walk(pub('/brand'));
  assert.deepEqual(BRAND_BYTES, onDisk, 'rerun scripts/build-brand-*.mjs (they rewrite lib/brand-files.generated.ts)');
  for (const [href, svg] of Object.entries(BRAND_SVG)) assert.equal(svg, readFileSync(pub(href), 'utf8'), href);
});

test('the geometry: mark is the square, app icon is 14/24 inset 5, and survives a round crop', () => {
  assert.match(BRAND_SVG['/brand/platinum-mark-white.svg'], /<rect width="24" height="24" fill="#fafafb"\/>/);
  const icon = BRAND_SVG['/brand/platinum-app-icon-dark.svg'];
  const m = icon.match(/<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/)!;
  const [x, , w] = [Number(m[1]), Number(m[2]), Number(m[3])];
  assert.equal(x, 5); assert.equal(w, 14);
  const corner = Math.hypot(12 - x, 12 - x);   // centre of the 24 tile to the square's corner
  assert.ok(corner < 12, `corner at ${corner.toFixed(2)} is inside the inscribed circle (12)`);
  // the wordmark: square F x F at the origin, letters from 2F
  const word = BRAND_SVG['/brand/platinum-wordmark-black.svg'];
  assert.match(word, /viewBox="0 0 401 48"><rect width="48" height="48" fill="#0a0a0a"\/><path d="M104\./);
});

test('the token parser follows the cascade: later blocks win, light starts from dark, @media and comments ignored', () => {
  const css = `
    .landing-root { --pt-400: #111111; --pt-800: #222222; }
    /* .landing-root { --pt-400: #commented; } */
    [data-pt-theme='light'] .landing-root { --pt-400: #aaaaaa; }
    @media (max-width: 600px) { .landing-root { --pt-400: #media; } }
    .landing-root .pt-label { --pt-400: #descendant; }
    .landing-root { --pt-400: #333333; }`;
  const t = parseLandingTokens(css);
  assert.equal(t.dark['--pt-400'], '#333333');
  assert.equal(t.light['--pt-400'], '#aaaaaa');
  assert.equal(t.light['--pt-800'], '#222222', 'a token light does not redefine keeps its dark value');
  // Valid CSS the first parser misread: no trailing semicolon, double quotes, a top-level @import first.
  const t2 = parseLandingTokens(`@import "x.css"; .landing-root{--pt-400:#111;} .landing-root{--pt-400:#222}
    [data-pt-theme="light"] .landing-root { --pt-400: #eee }`);
  assert.equal(t2.dark['--pt-400'], '#222');
  assert.equal(t2.light['--pt-400'], '#eee');
});

test('on the real landing.css every listed token resolves to a hex in both themes, and pt-400 is the last pass', () => {
  const css = src('app/_landing/landing.css');
  const t = parseLandingTokens(css);
  for (const k of [...Object.keys(SCALE_ROLES), ...Object.keys(CODE_ROLES)]) {
    assert.ok(hexOf(t.dark[k]) && hexOf(t.light[k]), `${k}: ${t.dark[k]} / ${t.light[k]}`);
  }
  // The old /brand page stated --pt-400 #a8a8af: the FIRST definition. The site renders the last one.
  const all = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/^\.landing-root \{[^}]*--pt-400:\s*(#[0-9a-f]+)/gim)].map((m) => m[1]);
  assert.ok(all.length >= 2, 'landing.css redefines --pt-400 in a later pass');
  assert.equal(t.dark['--pt-400'], all[all.length - 1]);
  assert.notEqual(t.dark['--pt-400'], all[0]);
  const metal = parseMetal(css);
  assert.match(metal.dark, /^linear-gradient\(180deg, #fafafb 0%/);
  assert.match(metal.light, /^linear-gradient\(180deg, #3a3a42 0%/);
});

test('the violet field is the landing shader palette, in the kit and in the wallpaper scene', () => {
  for (const file of ['app/_landing/journey-noise-bg.tsx', 'scripts/brand-wallpaper/scene.tsx']) {
    const s = src(file);
    assert.ok(s.includes(`colors={['${VIOLET_FIELD.colors.join("', '")}']}`), `${file} colors`);
    assert.ok(s.includes(`colorBack="${VIOLET_FIELD.back}"`), `${file} back`);
  }
});

test('/brand and /designsystem redirect to /design-system; the old route is gone', () => {
  const cfg = src('next.config.ts');
  assert.match(cfg, /\{ source: "\/brand", destination: "\/design-system", permanent: true \}/);
  assert.match(cfg, /\{ source: "\/designsystem", destination: "\/design-system", permanent: true \}/);
  assert.ok(!existsSync(join(WEB, 'app/brand/page.tsx')), 'a page at /brand would never render behind the redirect');
  assert.match(src('app/sitemap.ts'), /\/design-system/);
  assert.doesNotMatch(src('app/sitemap.ts'), /\$\{base\}\/brand`/);
});

test('the page reads no file at runtime except landing.css by a literal path (no whole-project tracing)', () => {
  const page = src('app/design-system/page.tsx');
  assert.doesNotMatch(page, /statSync|readdirSync/);
  const reads = [...page.matchAll(/readFileSync\((join\(process\.cwd\(\)[^)]*\)|[^,)]*)/g)].map((m) => m[1]);
  assert.deepEqual(reads, ["join(process.cwd(), 'app', '_landing', 'landing.css')"]);
  assert.doesNotMatch(page, /^'use client'/m, 'server component: the scale is parsed at build');
});

test('every page with the PtLogo header carries the brand menu', () => {
  // /cm draws its own header; every other Site page wears the shared one (app/_site/site-chrome.tsx). The landing
  // places the shared header and footer itself around its cell grid.
  assert.match(src('app/page.tsx'), /<SiteHeader\b/, 'app/page.tsx wears the shared site header');
  for (const file of ['app/_site/site-chrome.tsx', 'app/cm/[id]/page.tsx']) {
    assert.match(src(file), /<BrandMenu\b/, file);
  }
  for (const file of ['app/contact/page.tsx', 'app/design-system/page.tsx', 'app/not-found.tsx', 'app/_legal/legal-shell.tsx', 'app/blog/shell.tsx', 'app/changelog/page.tsx']) {
    assert.match(src(file), /<SiteShell\b/, `${file} wears the shared site header`);
  }
  const menu = src('components/brand-menu.tsx');
  assert.match(menu, /onContextMenu=\{onContextMenu\}/);
  assert.match(menu, /role="menu"/);
  assert.match(menu, /e\.key === 'Escape'/);
  assert.match(menu, /e\.key === 'Tab'/, 'Tab closes the menu');
  assert.match(menu, /if \(!menu\.current\?\.contains\(document\.activeElement\)\) return;/, 'arrows outside the menu are the page');
  assert.match(menu, /if \(refocus && inMenu\)/, 'focus returns to the logo only from inside the menu');
  assert.match(menu, /href=\{DESIGN_SYSTEM_PATH\}/);
});

test('the brand page and the logo kit offer no app icon (owner 2026-11-14: the tile reads as a donut)', () => {
  assert.ok(LOGOS.every((l) => !/app-icon/.test(l.id) && !/app-icon/.test(l.svg)), 'LOGOS has no app icon');
  assert.ok(![...unzip(pub(KIT_ZIP)).keys()].some((k) => k.includes('app-icon')), 'the kit zip has no app icon');
  const page = readFileSync(new URL('../app/design-system/page.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /App icon/);
});

test('contrast() is WCAG 2: black on white 21, a colour on itself 1, short hex expands', () => {
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 1e-9);
  assert.equal(contrast('#5e5e64', '#5e5e64'), 1);
  assert.ok(Math.abs(contrast('#fff', '#000') - 21) < 1e-9);
  assert.equal(contrast('#767676', '#ffffff').toFixed(2), '4.54');   // the classic AA grey
});

test('on the real landing.css --pt-500 is the dimmest text tone and --pt-600 is below text contrast in both themes', () => {
  const cr = textContrast(parseLandingTokens(src('app/_landing/landing.css')), Object.keys(SCALE_ROLES));
  assert.equal(cr.dimmest, '--pt-500');
  assert.equal(cr.next, '--pt-600');
  for (const th of ['dark', 'light'] as const) assert.ok(cr.ratio(th, '--pt-600')! < TEXT_CONTRAST, th);
});

test('a role that offers a tone for text or copy names a tone text can use, in both themes', () => {
  // The old table called --pt-700 "the dimmest text": 1.8:1 on the dark page, 1.7:1 on paper.
  const cr = textContrast(parseLandingTokens(src('app/_landing/landing.css')), Object.keys(SCALE_ROLES));
  const textRoles = Object.entries(SCALE_ROLES)
    .filter(([, role]) => /\btext\b|\bcopy\b/i.test(role) && !/\b(never|not for) text\b/i.test(role));
  assert.ok(textRoles.length >= 4, `${textRoles.length} text roles`);
  const low = textRoles.flatMap(([k]) => (['dark', 'light'] as const)
    .filter((th) => (cr.ratio(th, k) ?? 0) < TEXT_CONTRAST).map((th) => `${k} ${th} ${cr.ratio(th, k)?.toFixed(2)}`));
  assert.deepEqual(low, []);
});

test('the page states each tone\'s contrast from textContrast and hides the right-click tip on touch screens', () => {
  const page = src('app/design-system/page.tsx'), css = src('app/design-system/design-system.css');
  assert.match(page, /textContrast\(tokens, scale\)/);
  assert.match(page, /className="pt-ds-cr"/);
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\) \{ \.landing-root \.pt-ds-tip \{ display: none; \} \}/);
});

// Rules in landing.css whose text sits below 4.5:1 on purpose, each with why. `on` names the fill the text
// really sits on (checked at 4.5:1 there); `dead` rules style a component nothing imports (checked below).
const DIM_TEXT_OK: Record<string, { on?: string; dead?: string; why: string }> = {
  ".landing-root .pt-seg[data-on='true'] .pt-seg-unit": { on: '--pt-100', why: 'the unit inside a selected segment sits on its --pt-100 fill' },
  '.landing-root .pt-fcard-idx': { why: 'the 01-06 on the feature cards: pure decoration, the cards are not a sequence' },
  '.landing-root .pt-modal-val .chev': { dead: 'console-preview', why: 'a chevron glyph in the console mock' },
};
const DEAD_PREFIXES: [string, string][] = [['.landing-root .pt-console', 'console-preview'], ['.landing-root .pt-modal', 'console-preview']];

/** Each selector's last `color: var(--pt-N)` and `background: var(--pt-N)` in cascade order (top level and
 *  inside @media alike), so a later pass that lifts a rule counts. */
function lastColors(css: string) {
  const out = new Map<string, { color?: string; bg?: string }>();
  const body = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const color = [...m[2].matchAll(/(?<![-\w])color\s*:\s*var\((--pt-\d+)\)/g)].pop()?.[1];
    const bg = [...m[2].matchAll(/(?<![-\w])background(?:-color)?\s*:\s*var\((--pt-\d+)\)/g)].pop()?.[1];
    if (!color && !bg) continue;
    for (const s of m[1].split(',').map((x) => x.trim().replace(/\s+/g, ' ')).filter(Boolean)) {
      const cur = out.get(s) ?? {};
      out.set(s, { color: color ?? cur.color, bg: bg ?? cur.bg });
    }
  }
  return out;
}

test('every landing.css rule that colours text reads 4.5:1 on its fill in both themes, or says why not', () => {
  // Live on 2026-11-14 (axe 4.10, platinum.dev): the copy button and the pricing units sat at 3.1:1 dark,
  // 2.7:1 light; the /ptxp band notes at 1.8:1. They are --pt-500 now; a new dim rule fails here.
  const tokens = parseLandingTokens(src('app/_landing/landing.css'));
  const ratio = (th: 'dark' | 'light', fg: string, bg: string) => {
    const a = hexOf(tokens[th][fg]), b = hexOf(tokens[th][bg]);
    return a && b ? contrast(a, b) : 0;
  };
  const low: string[] = [];
  for (const [sel, { color, bg }] of lastColors(src('app/_landing/landing.css'))) {
    if (!color) continue;
    const ok = DIM_TEXT_OK[sel];
    const dead = ok?.dead ?? DEAD_PREFIXES.find(([p]) => sel.startsWith(p))?.[1];
    if (dead || (ok && !ok.on)) continue;
    const fill = ok?.on ?? bg ?? '--pt-950';
    for (const th of ['dark', 'light'] as const) {
      const r = ratio(th, color, fill);
      if (r < TEXT_CONTRAST) low.push(`${sel}: ${color} on ${fill} ${th} ${r.toFixed(2)}`);
    }
  }
  assert.deepEqual(low, []);
  for (const sel of Object.keys(DIM_TEXT_OK)) assert.ok(lastColors(src('app/_landing/landing.css')).has(sel), `stale exception: ${sel}`);
});

test('the dim rules excused as dead style a component nothing imports', () => {
  const files = (dir: string): string[] => readdirSync(join(WEB, dir), { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? (d.name === 'node_modules' ? [] : files(join(dir, d.name))) : /\.tsx?$/.test(d.name) ? [join(dir, d.name)] : []);
  const all = [...files('app'), ...files('components')];
  for (const name of new Set([...DEAD_PREFIXES.map(([, n]) => n), ...Object.values(DIM_TEXT_OK).flatMap((o) => o.dead ?? [])])) {
    const importers = all.filter((f) => !f.endsWith(`${name}.tsx`) && readFileSync(join(WEB, f), 'utf8').includes(`/${name}'`));
    assert.deepEqual(importers, [], `${name} is imported again: its dim text rules need 4.5:1`);
  }
});

test('site pages set no text in --pt-600 or --pt-700 inline, and the hero has no empty link', () => {
  for (const f of ['app/_legal/legal-shell.tsx', 'app/page.tsx', 'app/contact/page.tsx', 'app/design-system/page.tsx', 'app/cm/[id]/page.tsx', 'app/[code]/page.tsx']) {
    assert.doesNotMatch(src(f), /(?<![-\w])color:\s*'var\(--pt-(600|700)\)'/, f);
  }
  // axe link-name, live: <a id="hero-signup" href="/dashboard#signup"></a>, un-hidden whenever signups were open.
  assert.doesNotMatch(src('app/page.tsx'), /<a\b[^>]*\/>/);
  assert.doesNotMatch(src('app/_landing/cta-probe.tsx'), /getElementById\('hero-signup'\)/);
});

test('the claim page stays dark under the light theme: it restates every token light changes, at its dark value', () => {
  // Live 2026-11-14 with pt-theme=light: /G4J42's "Sign in" was #1f1f24 on the page's own #0b0b0d (1.19:1).
  const t = parseLandingTokens(src('app/_landing/landing.css'));
  const claim = src('app/[code]/claim.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const at = claim.indexOf("[data-pt-theme='light'] .landing-root.pt-claim {");
  assert.ok(at >= 0, 'claim.css pins the dark tokens under the light theme');
  const pinned = Object.fromEntries([...claim.slice(at, claim.indexOf('}', at)).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const changed = Object.keys(t.light).filter((k) => t.light[k] !== t.dark[k]);
  assert.ok(changed.length >= 12, `${changed.length} tokens change with the theme`);
  assert.deepEqual(Object.keys(pinned).sort(), changed.sort(), 'the pin lists exactly the tokens the light theme changes');
  for (const k of changed) assert.equal(pinned[k], t.dark[k], k);
  assert.ok(contrast(pinned['--pt-200'], '#0b0b0d') >= TEXT_CONTRAST, 'Sign in reads on the claim page');
});

test('nothing on the site moves on hover: hover changes colour only (DESIGN_SYSTEM.md hard rules)', () => {
  // The primary button lifted 1px and the "Start building" arrows slid right; the owner: "not in branding".
  const css = ['app/_landing/landing.css', 'app/design-system/design-system.css', 'app/contact/contact.css', 'app/[code]/claim.css', 'app/cm/[id]/cm.css']
    .map((f) => src(f).replace(/\/\*[\s\S]*?\*\//g, '')).join('\n');
  const moving = [...css.matchAll(/([^{}]*:hover[^{}]*)\{([^}]*)\}/g)].filter(([, , body]) => /transform|translate|scale\(/.test(body)).map(([, sel]) => sel.trim());
  assert.deepEqual(moving, [], 'a hover rule moves something');
  for (const f of ['app/page.tsx', 'app/design-system/page.tsx', 'app/contact/page.tsx', 'app/not-found.tsx']) {
    assert.doesNotMatch(src(f), /(group-)?hover:-?(translate|scale|rotate)/, f);
  }
});
