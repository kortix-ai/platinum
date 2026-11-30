// The docs layout (app/docs/(guides)/layout.tsx) renders its own elements straight into fumadocs'
// #nd-docs-layout grid, beside {children}. An element there with no grid cell auto-places into the first free
// one, which on a phone is the zero-width sidebar column: the column grows to fit it and pushes the header's
// search and menu buttons past the screen edge. #3192's automation note did that on every phone up to 393 px
// (prod 2026-11-15: menu button at x = 366-398 on iPhone SE/13, Pixel 5, Galaxy S8), and .pt-index had the same
// bug before it. Every element the layout puts in the grid must be given a cell by docs.css, below md as well.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const LAYOUT = readFileSync(join(WEB, 'app/docs/(guides)/layout.tsx'), 'utf8');
const CSS = readFileSync(join(WEB, 'app/docs/(guides)/docs.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The elements written directly inside <DocsLayout …>…</DocsLayout>: tags one indent level in, not {children}. */
function gridChildren(src: string): { tag: string; attrs: string }[] {
  const open = src.indexOf('<DocsLayout');
  const body = src.slice(src.indexOf('\n        >\n', open) + 10, src.indexOf('</DocsLayout>'));
  const indent = /\n(\s+)\S/.exec(body)?.[1] ?? '';
  return [...body.matchAll(new RegExp(`\\n${indent}<([a-zA-Z][\\w.]*)\\b([^>]*)>`, 'g'))].map((m) => ({ tag: m[1], attrs: m[2] }));
}

/** The declarations for `.pt-docs-root .<cls>` at the top level and inside the below-md media block. */
function placement(cls: string) {
  const media = /@media \(max-width: 47\.99rem\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? '';
  const top = CSS.replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');
  const rule = (css: string) => new RegExp(`\\.pt-docs-root \\.${cls} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  return { top: rule(top), phone: rule(media) };
}

test('the layout puts no element of its own in the grid; the automation note lives in the sidebar foot', () => {
  // The note was a strip in the grid's header cell above every page until 2026-11-30 (owner call): it now sits in
  // the sidebar's footer, which Fumadocs renders on desktop and in the phone's menu drawer, so nothing of ours
  // competes with fumadocs' header for a grid cell any more.
  assert.deepEqual(gridChildren(LAYOUT).map((k) => k.tag), []);
  const footer = LAYOUT.slice(LAYOUT.indexOf('footer: ('), LAYOUT.indexOf('</DocsLayout>'));
  assert.match(footer, /aria-label="Automation guidance"/);
  assert.match(footer, /\{AUTOMATION_POLICY\}/);
});

test('every element the layout puts in the grid has a cell from docs.css, on desktop and below md', () => {
  for (const kid of gridChildren(LAYOUT)) {
    const cls = /className="([^"]*)"/.exec(kid.attrs)?.[1].split(/\s+/).find((c) => c.startsWith('pt-'));
    assert.ok(cls, `<${kid.tag}> in the docs grid needs a pt- class that docs.css places`);
    const { top, phone } = placement(cls);
    // From md up fumadocs hides its header (md:hidden); the note keeps that empty cell, a strip above the page.
    assert.match(top, /grid-area:\s*header/, `.${cls} sits in the header cell from md up`);
    // Below md the header holds that cell: the note gets a row of its own in the main column, under the page.
    assert.match(phone, /grid-column:\s*main/, `.${cls} stays in the main column below md`);
    assert.match(phone, /grid-row:\s*4/, `.${cls} takes the row under the page below md, not a cell the header or page holds`);
  }
});

test('fumadocs still hides its header from md up, which the desktop placement relies on', () => {
  const header = readFileSync(join(WEB, 'node_modules/fumadocs-ui/dist/layouts/docs/slots/header.js'), 'utf8');
  assert.match(header, /id: "nd-subnav"[\s\S]{0,200}\[grid-area:header\][^"]*md:hidden/);
});
