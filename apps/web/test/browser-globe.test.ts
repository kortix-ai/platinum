// The New browser panel's globe (app/dashboard/browser-globe.ts and the data scripts/build-browser-globe.py
// generates): the lattice matches the generator, the countries decode, it turns to the right place the short
// way round, and it draws the lit country in the accent with a square mark on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GLOBE_POINTS } from '../app/dashboard/browser-globe-data';
import { between, drawGlobe, easeInOut, globeData, globeKnows, pointAt, project, viewFor } from '../app/dashboard/browser-globe';
import { PROXY_COUNTRIES } from '../app/dashboard/browser-create';

test('the lattice is the generator’s: same size, same golden-angle formula', () => {
  const gen = readFileSync(new URL('../scripts/build-browser-globe.py', import.meta.url), 'utf8');
  assert.match(gen, new RegExp(`^POINTS = ${GLOBE_POINTS}$`, 'm'));
  assert.match(gen, /y = 1 - 2 \* \(i \+ 0\.5\) \/ POINTS/);
  assert.match(gen, /GOLDEN = math\.pi \* \(3 - math\.sqrt\(5\)\)/);
  const [lat0] = pointAt(0), [latN] = pointAt(GLOBE_POINTS - 1);
  assert.ok(lat0 > 88 && latN < -88, 'pole to pole');
  for (let i = 0; i < GLOBE_POINTS; i += 97) {
    const [lat, lon] = pointAt(i);
    assert.ok(lat >= -90 && lat <= 90 && lon >= -180 && lon < 180, `point ${i}`);
  }
});

test('the countries decode: land points belong to real countries, and every centre is a proxy country', () => {
  const d = globeData();
  const land = d.owner.filter(Boolean);
  assert.ok(land.length > 1000 && land.length < 1500, `about 29% of the lattice is land (${land.length})`);
  const count = (c: string) => d.owner.filter((o) => o === c).length;
  assert.ok(count('US') > 40 && count('RU') > count('US') && count('BR') > 20, 'big countries hold many points');
  // Natural Earth names Kosovo XK, a user-assigned code: its land stays land, though no proxy exits there.
  const known = (c: string) => (PROXY_COUNTRIES as readonly string[]).includes(c) || c === 'XK';
  for (const code of new Set(land)) assert.ok(known(code), `${code} is an ISO country`);
  for (const code of d.centers.keys()) assert.ok(known(code), `${code} is an ISO country`);
  assert.ok(d.centers.size > 230);
  // A country too small for a lattice point still has a place on the globe.
  assert.equal(count('SG'), 0);
  assert.ok(globeKnows('SG') && globeKnows('MC') && globeKnows('US'));
  // US's label point is in the lower 48, Germany's in Germany.
  const us = d.centers.get('US')!, de = d.centers.get('DE')!;
  assert.ok(us.lat > 30 && us.lat < 45 && us.lon > -110 && us.lon < -85);
  assert.ok(de.lat > 48 && de.lat < 54 && de.lon > 7 && de.lon < 14);
});

test('it faces a country (tilted at most 50°), projects it to the centre, and turns the short way', () => {
  assert.equal(viewFor(null), null);
  assert.equal(viewFor('ZZ'), null);
  assert.equal(viewFor('NO')!.lat, 50, 'Norway is tilted to 50°');
  const de = viewFor('DE')!;
  const p = project(de.lat, de.lon, de);
  assert.ok(Math.abs(p.x) < 1e-9 && Math.abs(p.y) < 1e-9 && Math.abs(p.z - 1) < 1e-9);
  assert.ok(project(-de.lat, de.lon + 180, de).z < 0, 'the far side faces away');
  const mid = between({ lat: 0, lon: 170 }, { lat: 0, lon: -170 }, 0.5);
  assert.ok(Math.abs(Math.abs(mid.lon) - 180) < 1e-9, 'across the antimeridian, not around the world');
  assert.equal(easeInOut(0), 0);
  assert.equal(easeInOut(1), 1);
  assert.equal(easeInOut(0.5), 0.5);
});

test('it draws square dots, the lit country in the accent, and a square mark on its centre', () => {
  const calls: { fill: string; w: number }[] = [];
  const strokes: string[] = [];
  const ctx = {
    fillStyle: '', strokeStyle: '', globalAlpha: 1, lineWidth: 1,
    clearRect() {},
    fillRect(_x: number, _y: number, w: number) { calls.push({ fill: this.fillStyle, w }); },
    strokeRect() { strokes.push(this.strokeStyle); },
  };
  const colors = { sea: 'SEA', land: 'LAND', accent: 'LIT' };
  drawGlobe(ctx as unknown as CanvasRenderingContext2D, 148, 2, viewFor('US')!, 'US', colors);
  const lit = calls.filter((c) => c.fill === 'LIT');
  assert.ok(lit.length > 20, 'the United States is lit');
  assert.ok(calls.some((c) => c.fill === 'LAND') && calls.some((c) => c.fill === 'SEA'));
  assert.ok(calls.length < GLOBE_POINTS * 0.6, 'only the facing half is drawn');
  assert.deepEqual(strokes, ['LIT']);
  // A country without points (Singapore) is marked all the same; nothing lit draws no mark.
  calls.length = 0; strokes.length = 0;
  drawGlobe(ctx as unknown as CanvasRenderingContext2D, 148, 1, viewFor('SG')!, 'SG', colors);
  assert.deepEqual(strokes, ['LIT']);
  strokes.length = 0;
  drawGlobe(ctx as unknown as CanvasRenderingContext2D, 148, 1, { lat: 20, lon: 0 }, null, colors, true);
  assert.deepEqual(strokes, []);
});
