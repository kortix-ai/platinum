// "On this page" in the docs: one row per heading behind its mark, and how much of the page is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { TOCProvider } from 'fumadocs-ui/components/toc';
import { DocsTOC } from '../components/docs-toc';

const render = (toc: { title: string; url: string; depth: number }[]) =>
  renderToStaticMarkup(<TOCProvider toc={toc}><DocsTOC /></TOCProvider>);

test('every heading has a row with a mark, at its depth, under the share of the page read', () => {
  const html = render([{ title: 'Stop', url: '#stop', depth: 2 }, { title: 'When a wait runs out', url: '#wait', depth: 3 }]);
  assert.deepEqual([...html.matchAll(/class="pt-toc-link" data-depth="(\d)"/g)].map((m) => m[1]), ['2', '3']);
  assert.equal(html.match(/class="pt-toc-mark"/g)?.length, 2);
  assert.match(html, /class="pt-toc-pct"[^>]*>0%</);
  assert.doesNotMatch(html, /Back to top/, 'not at the top of the page');
});

test('a page without headings has no list', () => {
  assert.doesNotMatch(render([]), /pt-toc-/);
});
