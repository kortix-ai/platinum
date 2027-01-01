// The inline error line: no message renders nothing (no empty row in a gap
// container), a message renders one alert carrying the caller's look, and a
// retry in flight dims it rather than removing it. node:test like the other
// web tests (the web tsconfig has no bun types).
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { InlineError } from '../components/inline-error';

test('no message renders nothing', () => {
  assert.equal(renderToStaticMarkup(<InlineError msg="" />), '');
  assert.equal(renderToStaticMarkup(<InlineError msg={null} busy />), '');
});

test('a message is one alert with the caller classes, dimmed while busy', () => {
  const html = renderToStaticMarkup(<InlineError msg="Try again in a minute." className="text-red-300 mt-2" />);
  assert.match(html, /class="ierr"/);
  assert.match(html, /role="alert" class="text-red-300 mt-2">Try again in a minute\./);
  assert.match(renderToStaticMarkup(<InlineError msg="no" busy />), /ierr-stale/);
});
