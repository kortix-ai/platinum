// The API reference's "copy link to this field" buttons. @fumadocs/api-docs (0.0.4, and still 0.2.9, the latest)
// renders them icon-only with no accessible name: axe's button-name failed 27 times on POST /v1/sandboxes, once
// per field, and a screen reader announced each as "button". patches/ gives them type="button" and an
// aria-label naming the field; bun applies it at install (package.json patchedDependencies).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WEB = resolve(import.meta.dirname, '..');
const PATCH = 'patches/@fumadocs%2Fapi-docs@0.0.4.patch';

test('the patch is declared, exists, and is the one hunk (bun patch also wrote 89 bogus deletions of bundled files)', () => {
  const pkg = JSON.parse(readFileSync(join(WEB, 'package.json'), 'utf8'));
  assert.equal(pkg.patchedDependencies?.['@fumadocs/api-docs@0.0.4'], PATCH);
  assert.ok(existsSync(join(WEB, PATCH)));
  const diff = readFileSync(join(WEB, PATCH), 'utf8');
  assert.equal(diff.match(/^diff --git /gm)?.length, 1, 'one file');
  assert.doesNotMatch(diff, /deleted file/);
  assert.match(diff, /^\+\s+"aria-label": isChecked \? `Link to \$\{name\} copied` : `Copy link to \$\{name\}`,$/m);
});

test('the installed package carries it: the copy-link button has a name', () => {
  const pkg = JSON.parse(readFileSync(join(WEB, 'node_modules/fumadocs-openapi/package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@fumadocs/api-docs'], '0.0.4', 'fumadocs-openapi still pins the patched version');
  const src = readFileSync(join(WEB, 'node_modules/@fumadocs/api-docs/dist/components/schema/client.js'), 'utf8');
  const button = src.slice(src.lastIndexOf('jsx("button"', src.indexOf('jsx(LinkIcon')), src.indexOf('jsx(LinkIcon'));
  assert.match(button, /"aria-label": isChecked/);
  assert.match(button, /type: "button"/);
});
