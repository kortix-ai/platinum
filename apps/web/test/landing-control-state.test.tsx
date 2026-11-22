// The landing's choice controls showed their state only as a style, so a screen reader announced every option the
// same ("2, button") and never which one was on: the pricing calculator's vCPU / RAM / disk pickers (the prices
// on screen depend on them), the install snippet's CLI / TypeScript / Python switch, and the sticky section bar.
// WCAG 4.1.2 (name, role, value). Rendered here as the server sends them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Economics from '../app/_landing/economics';
import InstallCode from '../app/_landing/install-code';
import ScrollSpyTabs from '../app/_landing/scroll-spy-tabs';

// A button's name as a screen reader reads it: aria-hidden content (the language icons draw "TS" in SVG) left out.
const buttons = (html: string) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
  .map((m) => ({ attrs: m[1], text: m[2].replace(/<(\w+)\b[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '') }));
const pressed = (attrs: string) => attrs.match(/aria-pressed="(true|false)"/)?.[1];

test('each pricing picker is a labelled group whose chosen option says it is pressed', () => {
  const html = renderToStaticMarkup(<Economics />);
  const groups = [...html.matchAll(/<div id="([^"]+)"[^>]*>(vCPU|RAM|Disk)<\/div><div class="flex" role="group" aria-labelledby="([^"]+)">([\s\S]*?)<\/div>/g)];
  assert.deepEqual(groups.map((g) => g[2]), ['vCPU', 'RAM', 'Disk']);
  const chosen: Record<string, string> = {};
  for (const [, id, label, labelledBy, inner] of groups) {
    assert.equal(labelledBy, id, `${label}: the group is named by its visible label`);
    const opts = buttons(inner);
    assert.ok(opts.every((b) => pressed(b.attrs) !== undefined), `${label}: every option has aria-pressed`);
    const on = opts.filter((b) => pressed(b.attrs) === 'true');
    assert.equal(on.length, 1, `${label}: exactly one option is pressed`);
    chosen[label] = on[0].text;
  }
  assert.deepEqual(chosen, { vCPU: '2', RAM: '4GB', Disk: '10GB' }, 'the defaults the prices are computed for');
});

test('the install snippet switch says which snippet is shown', () => {
  const html = renderToStaticMarkup(<InstallCode html={{ cli: '<span>pt</span>', ts: '', py: '' }} />);
  assert.match(html, /role="group" aria-label="Install with"/);
  const tabs = buttons(html).filter((b) => pressed(b.attrs) !== undefined);
  assert.deepEqual(tabs.map((b) => [b.text.trim(), pressed(b.attrs)]), [['CLI', 'true'], ['TypeScript', 'false'], ['Python', 'false']]);
});

test('the sticky section bar marks the current section, and only it', () => {
  const html = renderToStaticMarkup(
    <ScrollSpyTabs tabs={[{ id: 'readme', label: 'README' }, { id: 'pricing', label: 'Pricing' }]} scrollRoot={createRef()} />,
  );
  const tabs = buttons(html);
  assert.deepEqual(tabs.map((b) => b.attrs.includes('aria-current="location"')), [true, false]);
});

test('a page tab (Docs, Blog) is a link crawlers follow; a section tab stays a button', () => {
  const html = renderToStaticMarkup(
    <ScrollSpyTabs
      tabs={[
        { id: 'readme', label: 'README' },
        { id: 'docs', label: 'Docs', href: '/docs' },
        { id: 'blog', label: 'Blog', href: '/blog', wide: true },
      ]}
      scrollRoot={createRef()}
    />,
  );
  assert.match(html, /<a href="\/docs" class="pt-tab pt-frame-r"[^>]*>Docs<\/a>/);
  assert.match(html, /<a href="\/blog" class="pt-tab pt-frame-r pt-tab-wide"[^>]*>Blog<\/a>/);
  assert.equal(buttons(html).length, 1, 'only the section tab is a button');
});
