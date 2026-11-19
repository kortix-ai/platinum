// /ptxp: the brand field (app/ptxp/_public/field.ts) and the terminal demo
// script. The field's default band is the CLI's (ptxp-ui src/brand.rs): the
// two frames below are what `brand::field(f, w)` printed when the port was
// checked (1,800 frames, widths 48–96, all equal). A change to brand.rs's
// cloud tuning lands in field.ts's CLOUD and here together.
// node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BAND_H, CONDENSE, CLI_BAND, Layer, MARK, field, rows, scaleMark } from '../app/ptxp/_public/field';
import { CHAPTERS, chapterMs, render } from '../app/ptxp/_public/demo-script';
import { PHASES, STATS } from '../app/ptxp/_public/content';

test('frame 5 at width 80 is the CLI band: particles in flight, a ghost of the mark', () => {
  assert.deepEqual(rows(field(5, 80)), [
    '                                    ·                                 ·         ',
    '   ··▀···▄  ··▀██▀▀▀  ▀█▄• ▄█▀  ██▀▀▀▀▄      ·                ···            ·  ',
    '   ··▄·▄·▀     ██   •   ▀██▀ ·  ██▄▄▄▄▀  ·               · ···•••··      ·•·••··',
    '   █·          █·•  ••  ▄██▄ ·  ██  •  ·        ·    •·•••···•·•··•·••·• ··•··· ',
    '   █·          █·     ▄█▀ ·▀█▄  ██       ·    ·····  ·•·•••· · ·· ··•••         ',
    '─ ─── ─── ─── ─── ─── ─── ─── ─── ─── ─── ─── ───•───•···•··   ·   ····         ',
  ]);
});

test('frame 47 at width 72 is the CLI band: the mark whole, motes, the pulse', () => {
  assert.deepEqual(rows(field(47, 72)), [
    '                                                                        ',
    '   ██▀▀▀▀▄  ▀▀▀██▀▀▀  ▀█▄  ▄█▀  ██▀▀▀▀▄    •·                          ·',
    '   ██▄▄▄▄▀     ██       ▀██▀    ██▄▄▄▄▀·    •·   ··       ···        ··•',
    '   ██          ██       ▄██▄    ██       •·    ··••··   ··••··  ··•··   ',
    '   ██          ██     ▄█▀  ▀█▄  ██             ······    ·•··· · ····   ',
    ' ─── ─── ─── ─── ─── ──━━━── ─── ─── ─── ───·─── ─── ─── ─── ─── ─── ───',
  ]);
});

test('a frame is a pure function of its inputs; the mark is whole once condensed', () => {
  assert.deepEqual(rows(field(37, 80)), rows(field(37, 80)));
  assert.notDeepEqual(rows(field(37, 80)), rows(field(38, 80)));
  assert.equal(rows(field(5, 48)).length, BAND_H);
  const settled = rows(field(CONDENSE, 96));
  MARK.forEach((m, y) => assert.equal(settled[CLI_BAND.top + y].slice(3, 3 + 36), m));
});

test('the scaled mark stays on the grid and condenses on a tall band', () => {
  assert.deepEqual(scaleMark(1), MARK);
  for (const s of [2, 3]) {
    const m = scaleMark(s);
    assert.equal(m.length, MARK.length * s);
    for (const r of m) assert.equal([...r].length, 36 * s);
    const band = { h: 6 * s + 8, indent: 9, top: 6, mark: m };
    const fr = field(CONDENSE, 200, band);
    let cells = 0;
    for (let i = 0; i < fr.layer.length; i++) if (fr.layer[i] === Layer.Mark) cells++;
    assert.equal(cells, m.join('').replace(/ /g, '').length);
  }
});

test('every demo chapter ends on its last line, then waits', () => {
  for (let i = 0; i < CHAPTERS.length; i++) {
    const end = render(i, chapterMs(i));
    assert.ok(end.lines.length > 0, CHAPTERS[i].id);
    assert.equal(end.cursor, false);
    assert.equal(render(i, 0).lines.length <= 1, true);
  }
  const scale = render(3, chapterMs(3));
  const done = scale.lines.filter((l) => l.map(([, t]) => t).join('').includes('✓ main-'));
  assert.equal(done.length, 5);
  assert.ok(render(2, chapterMs(2)).flags.has('browser'));
});

test('the numbers are the bench run’s, with units', () => {
  for (const s of STATS) assert.match(`${s.v}${s.unit}`, /^\d+(\.\d+)?(ms|s)$/);
  // The 2026-10-24 bench run (reports/experience/numbers.json): p50 57 ms. The
  // phase table and the headline stat quote the same measurement.
  const echo = PHASES.find((p) => p.k === 'Keystroke echo');
  assert.equal(echo?.v, '57 ms');
  const p50 = STATS.find((s) => s.k.startsWith('Keystroke echo'));
  assert.equal(`${p50?.v} ${p50?.unit}`, echo?.v);
});
