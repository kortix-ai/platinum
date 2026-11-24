// The Inference tab's model logos: every model shows its maker's logo (a file
// from this origin, never a CDN), a private model carries the Internal badge,
// and Kortix Hula's mark is the animated hoop with a still frame for reduced
// motion. node:test like the other web tests (the web tsconfig has no bun types).
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { MODEL_MAKERS, modelMaker, makerLogoUrl, modelMonogram } from '../lib/model-makers';
import { ModelLogo, ModelLabel } from '../components/model-logo';
import {
  HOOP_CELLS, HULA_LOOP_TICKS, HULA_PALETTE, HULA_STILL_TICK, MARK_CELLS, hulaFrame, type Grain,
} from '../components/kortix-hula';

const here = import.meta.dirname;
const dir = resolve(here, '../public/model-logos');
const page = readFileSync(resolve(here, '../app/dashboard/page.tsx'), 'utf8');

// GET /v1/inference/models today (apps/api/src/inferenceModels.ts), and a prototype.
const CATALOG = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', maker: 'deepseek' },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', maker: 'zai' },
  // Compatibility ids that name another maker's model: the name decides.
  { id: 'qwen3.8-27b', name: 'DeepSeek V4.1 Flash (voice fast lane)', maker: 'deepseek' },
  { id: 'gpt-oss-20b', name: 'DeepSeek V4.1 Flash (voice router)', maker: 'deepseek' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', maker: 'gemini' },
  { id: 'whisper-large-v3', name: 'Inworld STT 1', maker: 'inworld' },
  { id: 'whisper-large-v3-turbo', name: 'Inworld STT 1', maker: 'inworld' },
  { id: 'inworld-tts-2', name: 'Inworld TTS-2', maker: 'inworld' },
  { id: 'inworld-tts-2-flash', name: 'Inworld TTS-2 Flash', maker: 'inworld' },
  { id: 'hula', name: 'Kortix Hula', maker: 'kortix' },
  { id: 'hula-proto', name: 'Hula (prototype)', maker: 'kortix' },
];

describe('which maker a model has', () => {
  for (const m of CATALOG) {
    test(`${m.id} -> ${m.maker}`, () => assert.equal(modelMaker(m)?.key, m.maker));
  }

  test('the id decides when the name names no maker, as the brief maps it', () => {
    const cases: [string, string][] = [
      ['deepseek-r9', 'deepseek'], ['glm-6', 'zai'], ['qwen4-8b', 'qwen'], ['gemini-4-pro', 'gemini'],
      ['gpt-oss-120b', 'openai'], ['whisper-large-v4', 'openai'], ['inworld-tts-3', 'inworld'], ['hula-b', 'kortix'],
    ];
    for (const [id, key] of cases) assert.equal(modelMaker({ id, name: 'Voice router' })?.key, key, id);
    assert.equal(modelMaker({ id: 'whisper-large-v3', name: 'Whisper Large v3' })?.key, 'openai');
  });

  test('an unknown model has no maker and a monogram of its own name', () => {
    assert.equal(modelMaker({ id: 'acme-1', name: 'Acme One' }), null);
    assert.equal(modelMonogram({ id: 'acme-1', name: 'Acme One' }), 'A');
    assert.equal(modelMonogram({ id: '3x-small' }), '3');
    assert.equal(modelMonogram({ id: 'inworld-tts-2', name: 'Inworld TTS-2' }), 'I');
  });
});

describe('the logo files', () => {
  test('every maker with a logo has its file here, an SVG that loads nothing from elsewhere', () => {
    const files = new Set(readdirSync(dir));
    const withLogo = MODEL_MAKERS.filter(m => m.logo);
    assert.deepEqual(withLogo.map(m => m.key).sort(), ['deepseek', 'gemini', 'openai', 'qwen', 'zai']);
    for (const m of withLogo) {
      assert.ok(files.has(m.logo!), `${m.logo} is missing`);
      const svg = readFileSync(resolve(dir, m.logo!), 'utf8');
      assert.match(svg, /^<svg[\s>]/, `${m.logo} is not an SVG`);
      assert.deepEqual([...svg.matchAll(/https?:\/\/[^"'\s)]+/g)].map(x => x[0]).filter(u => u !== 'http://www.w3.org/2000/svg'), [], m.logo);
      assert.doesNotMatch(svg, /<script|<image|<foreignObject|xlink:href|\shref=/i, m.logo);
      assert.ok(svg.length < 4096, `${m.logo} is ${svg.length} bytes`);
      if (m.mono) assert.match(svg, /fill="currentColor"/, `${m.logo} is drawn as a mask: it must be one colour`);
    }
    assert.equal(MODEL_MAKERS.find(m => m.key === 'kortix')?.animated, true);
  });

  test('the README names the icon set, its version and its licence', () => {
    const readme = readFileSync(resolve(dir, 'README.md'), 'utf8');
    assert.match(readme, /@lobehub\/icons-static-svg/);
    assert.match(readme, /1\.101\.0/);
    assert.match(readme, /MIT/);
    for (const m of MODEL_MAKERS.filter(x => x.logo)) assert.ok(readme.includes('`' + m.logo + '`'), `README lists ${m.logo}`);
  });

  test('a logo URL is always this origin, never a CDN', () => {
    for (const m of MODEL_MAKERS) {
      const url = makerLogoUrl(m);
      if (url) assert.match(url, /^\/model-logos\/[a-z0-9-]+\.svg$/);
    }
    const sources = ['../lib/model-makers.ts', '../components/model-logo.tsx', '../components/kortix-hula.tsx']
      .map(f => readFileSync(resolve(here, f), 'utf8'));
    for (const s of sources) assert.doesNotMatch(s, /https?:\/\//);
  });

  test('a maker is who built the model, never a vendor that serves it', () => {
    const table = readFileSync(resolve(dir, 'makers.json'), 'utf8').toLowerCase();
    for (const vendor of ['openrouter', 'zen', 'groq', 'morph', 'together', 'fireworks', 'deepinfra', 'parasail', 'modal']) {
      assert.ok(!table.includes(`"${vendor}`), `makers.json names the vendor ${vendor}`);
    }
  });
});

describe('what a model row renders', () => {
  const html = (m: object, size?: number) => renderToStaticMarkup(<ModelLogo model={m} size={size} />);

  test('a colour logo is an img of the file, decorative, with the maker on hover', () => {
    const s = html({ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' });
    assert.match(s, /<img [^>]*src="\/model-logos\/deepseek.svg"/);
    assert.match(s, /alt=""/);
    assert.match(s, /title="DeepSeek"/);
    assert.match(s, /data-model-logo="deepseek"/);
    assert.match(s, /width="20" height="20"/);
  });

  test('a one-colour logo is a mask in the text colour', () => {
    const s = html({ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }, 24);
    assert.match(s, /data-logo-kind="mono"/);
    assert.match(s, /mask-image:url\(\/model-logos\/zai.svg\)/);
    assert.match(s, /width:24px;height:24px/);
  });

  test('Kortix Hula is the animated canvas', () => {
    const s = html({ id: 'hula', name: 'Kortix Hula' }, 32);
    assert.match(s, /^<canvas /);
    assert.match(s, /data-logo-kind="animated"/);
    assert.match(s, /title="Kortix"/);
    assert.match(s, /width:32px;height:32px/);
  });

  test('a maker without a file and an unknown model get a monogram', () => {
    assert.match(html({ id: 'inworld-tts-2', name: 'Inworld TTS-2' }), /data-logo-kind="monogram"[^>]*>I<\/span>$/);
    assert.match(html({ id: 'acme-1', name: 'Acme One' }), /data-model-logo="none"[^>]*>A<\/span>$/);
  });

  test('a private model carries the Internal badge, a public one does not', () => {
    const priv = renderToStaticMarkup(<ModelLabel model={{ id: 'hula', name: 'Kortix Hula', private: true }} />);
    assert.match(priv, />Kortix Hula<\/span><span class="pt-model-internal"[^>]*>Internal<\/span>/);
    const pub = renderToStaticMarkup(<ModelLabel model={{ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' }} />);
    assert.doesNotMatch(pub, /Internal/);
    assert.match(pub, /data-model-logo="zai"/);
  });
});

describe('the Inference tab uses them', () => {
  const fn = (name: string) => {
    const start = page.indexOf(`function ${name}(`);
    assert.ok(start > -1, `${name} must exist in page.tsx`);
    return page.slice(start, page.indexOf('\n}\n', start));
  };

  test('each model row shows its logo and, when private, the Internal badge', () => {
    const row = fn('InferenceModelRow');
    assert.match(row, /h\(ModelLogo, \{ model: m, size: 20 \}\)/);
    assert.match(row, /m\.private && h\(InternalBadge\)/);
  });

  test('both model pickers show logo, name and badge for each option and the selected model', () => {
    assert.match(fn('Inference'), /h\('option', \{ key: m\.id, value: m\.id \}, h\(ModelLabel, \{ model: m \}\)\)/);
    assert.match(fn('InferencePlayground'), /h\('option', \{ key: m\.id, value: m\.id \}, h\(ModelLabel, \{ model: m \}\)\)/);
  });

  test('the usage table and the playground answer show the logo too', () => {
    assert.match(fn('Inference'), /h\(ModelLogo, \{ model: modelOf\(u\.model\), size: 16 \}\)/);
    assert.match(fn('InferencePlayground'), /h\(ModelLogo, \{ model: models\.find\(m => m\.id === model\) \|\| \{ id: model \}, size: 32/);
  });
});

describe('Kortix Hula, animated', () => {
  const key = (g: { x: number; y: number }) => `${g.x},${g.y}`;
  const solid = (grains: Grain[]) => grains.filter(g => (g.alpha ?? 1) === 1);
  const hoop = new Set(HOOP_CELLS.map(key));

  test('the hoop is a point-symmetric ring and the symbol is mirror-symmetric, both 16x16', () => {
    for (const c of HOOP_CELLS) assert.ok(hoop.has(`${15 - c.x},${15 - c.y}`), `hoop ${c.x},${c.y} has no twin`);
    const mark = new Set(MARK_CELLS.map(key));
    for (const c of MARK_CELLS) assert.ok(mark.has(`${15 - c.x},${c.y}`), `mark ${c.x},${c.y} has no mirror`);
    for (const c of [...HOOP_CELLS, ...MARK_CELLS]) assert.ok(c.x >= 0 && c.x < 16 && c.y >= 0 && c.y < 16);
    // A ring: the centre is empty and every cell has a ring neighbour on two sides (no stray pixel).
    assert.ok(!hoop.has('7,7') && !hoop.has('8,8'));
    for (const c of HOOP_CELLS) {
      const n = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dy]) => hoop.has(`${c.x + dx},${c.y + dy}`)).length;
      assert.ok(n >= 2, `hoop cell ${c.x},${c.y} has ${n} neighbours`);
    }
  });

  test('the still frame for reduced motion is the whole hoop in its four colours', () => {
    const still = hulaFrame(HULA_STILL_TICK);
    assert.deepEqual(new Set(still.map(key)), hoop);
    assert.equal(still.length, HOOP_CELLS.length);
    assert.ok(still.every(g => g.ink >= 0 && (g.alpha ?? 1) === 1));
    assert.deepEqual(new Set(still.map(g => g.ink)), new Set([0, 1, 2, 3]));
    assert.equal(HULA_PALETTE.length, 4);
  });

  test('the loop starts on the symbol in ink and comes back to it', () => {
    const first = hulaFrame(0);
    assert.deepEqual(new Set(first.map(key)), new Set(MARK_CELLS.map(key)));
    assert.ok(first.every(g => g.ink === -1));
    assert.deepEqual(new Set(hulaFrame(HULA_LOOP_TICKS - 1).map(key)), new Set(MARK_CELLS.map(key)));
    assert.deepEqual(hulaFrame(HULA_LOOP_TICKS).map(key), first.map(key));
  });

  test('sand falls in ink and takes a rim colour only where it lands: the rim stays clean', () => {
    let landedSome = false, fellSome = false;
    for (let t = 27; t < 99; t++) {
      for (const g of solid(hulaFrame(t))) {
        if (g.ink >= 0) { assert.ok(hoop.has(key(g)), `tick ${t}: a coloured grain at ${key(g)} is off the rim`); landedSome = true; }
        else fellSome = true;
      }
    }
    assert.ok(landedSome && fellSome);
  });

  test('the hoop is already spinning, faint, while the first grains land', () => {
    // Find the first tick a grain lands; the rest of the rim is there as a faint ghost, and turning.
    let t = 27;
    while (!solid(hulaFrame(t)).some(g => g.ink >= 0)) t++;
    assert.ok(t < 99);
    const ghost = (tick: number) => hulaFrame(tick).filter(g => (g.alpha ?? 1) < 1);
    const now = ghost(t);
    assert.ok(now.length > HOOP_CELLS.length / 2, `only ${now.length} ghost cells at tick ${t}`);
    const colourAt = (tick: number) => new Map(ghost(tick).map(g => [key(g), g.ink]));
    const a = colourAt(t), b = colourAt(t + 8);
    assert.ok([...a].some(([k, ink]) => b.has(k) && b.get(k) !== ink), 'the ghost rim does not turn');
  });

  test('the hoop holds and spins between the pours', () => {
    const a = hulaFrame(110), b = hulaFrame(126);
    assert.deepEqual(new Set(a.map(key)), hoop);
    assert.notDeepEqual(a.map(g => g.ink), b.map(g => g.ink));
  });
});
