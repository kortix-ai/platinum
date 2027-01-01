import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'mdast';
import remarkSandboxMotion from '../lib/remark-sandbox-motion';
import { SCENES } from '../components/sandbox-motion/scene-names';
import { SandboxMotion } from '../components/sandbox-motion/scenes';

const DOCS = join(import.meta.dirname, '../../../docs');

test('a sandbox-motion fence becomes the component; an unknown scene stays a code block', () => {
  const tree = {
    type: 'root',
    children: [
      { type: 'code', lang: 'sandbox-motion', value: 'stop\nA stop saves memory.' },
      { type: 'code', lang: 'sandbox-motion', value: 'stopp\nA typo.' },
    ],
  } as unknown as Root;
  remarkSandboxMotion()(tree);
  const [a, b] = tree.children as any[];
  assert.equal(a.type, 'mdxJsxFlowElement');
  assert.equal(a.name, 'SandboxMotion');
  assert.deepEqual(a.attributes.map((x: any) => [x.name, x.value]), [['scene', 'stop'], ['caption', 'A stop saves memory.']]);
  assert.equal(b.type, 'code');
});

test('every scene renders as a described image whose state names are API states, and plays only in play mode', () => {
  const STATES = new Set(['provisioning', 'running', 'stopping', 'stopped', 'starting', 'archiving', 'archived', 'unarchiving', 'resuming', 'pending', 'mounted']);
  for (const s of SCENES) {
    const html = renderToStaticMarkup(<SandboxMotion scene={s} />);
    assert.match(html, /role="img"/, s);
    assert.match(html, /<title[^>]*>[^<]+<\/title><desc[^>]*>[^<]+<\/desc>/, s);
    assert.match(html, /class="sx sx-[a-z]+ sx-play"/, s);
    for (const m of html.matchAll(/class="sx-state[^"]*"[^>]*><tspan[^>]*>([^<]+)</g)) assert.ok(STATES.has(m[1]), `${s}: ${m[1]}`);
    assert.doesNotMatch(renderToStaticMarkup(<SandboxMotion scene={s} mode="hover" />), /class="sx sx-[a-z]+ sx-play"/, s);
  }
});

test('every sandbox-motion fence in the docs names a real scene', () => {
  let n = 0;
  for (const f of readdirSync(DOCS).filter((f) => f.endsWith('.md'))) {
    for (const m of readFileSync(join(DOCS, f), 'utf8').matchAll(/```sandbox-motion\n([^\n]*)\n/g)) {
      n++;
      assert.ok((SCENES as readonly string[]).includes(m[1].trim()), `${f}: ${m[1]}`);
    }
  }
  assert.ok(n >= 7, `fences: ${n}`);
});
