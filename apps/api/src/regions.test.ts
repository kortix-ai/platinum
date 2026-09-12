// Region registry invariants. The model is public region → datacenters; these
// guard the resolution logic AND that no live datacenter is orphaned from a
// public region (an orphaned DC's hosts can't be reached via the public region
// API — exactly the leak/fallback gap this replaced). Run: `bun test src/regions.test.ts`.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  resolveRegionToDatacenters, listRegions,
  normalizeToPublicRegion, publicRegionForDatacenter, isPublicRegion, isKnownDatacenter,
} from './regions';

// The datacenters live hosts report TODAY (hosts.region): fr-par = the EU dev
// box, nl-ams = the prod cluster. If a new DC is added it MUST be mapped into a
// public region here, or public-region placement skips it.
const LIVE_DATACENTERS = ['fr-par', 'nl-ams'];

test('every public region maps to ≥1 datacenter', () => {
  for (const { key, datacenters } of listRegions()) {
    expect(datacenters.length, `region ${key} has no datacenters`).toBeGreaterThan(0);
  }
});

test('every live datacenter is mapped to a public region (none orphaned)', () => {
  for (const dc of LIVE_DATACENTERS) {
    expect(isKnownDatacenter(dc), `datacenter ${dc} is not in any public region — placement would skip it`).toBe(true);
    expect(isPublicRegion(publicRegionForDatacenter(dc)!), `${dc} maps to a non-region`).toBe(true);
  }
});

test('resolveRegionToDatacenters: public → its DCs, legacy DC → [dc], unknown/empty → null', () => {
  // Resolve against the live registry. A developer database may intentionally
  // override placement.regions, so comparing the resolver to the code fallback
  // makes this otherwise-pure invariant depend on stale local app_config.
  const liveEuWest = listRegions().find((region) => region.key === 'eu-west');
  expect(liveEuWest).toBeDefined();
  expect(resolveRegionToDatacenters('eu-west')).toEqual(liveEuWest!.datacenters);
  expect(resolveRegionToDatacenters('fr-par')).toEqual(['fr-par']);   // legacy raw DC pin
  expect(resolveRegionToDatacenters('us-moon')).toBeNull();           // unknown → anywhere
  expect(resolveRegionToDatacenters('')).toBeNull();
  expect(resolveRegionToDatacenters(null)).toBeNull();
});

test('a public region pools >1 DC so capacity falls back (the QA #6 fix)', () => {
  // eu-west must include both EU DCs, so a sandbox pinned to one full DC still
  // places on the sibling instead of 503ing.
  const dcs = resolveRegionToDatacenters('eu-west')!;
  expect(dcs).toContain('fr-par');
  expect(dcs).toContain('nl-ams');
  expect(dcs.length).toBeGreaterThan(1);
});

test('normalizeToPublicRegion lifts a legacy DC pin to its public region (enables fallback)', () => {
  expect(normalizeToPublicRegion('nl-ams')).toBe('eu-west'); // template pinned to a DC → whole region
  expect(normalizeToPublicRegion('eu-west')).toBe('eu-west');
  expect(normalizeToPublicRegion('nope')).toBeNull();
});

test('us-east is a ready-to-arm preset: known region, resolves to itself, self-tag matches', () => {
  expect(isPublicRegion('us-east')).toBe(true);              // valid create param
  expect(resolveRegionToDatacenters('us-east')).toEqual(['us-east']);
  // A host that registers with the region preset directly (installer default)
  // must place: the preset key is in its own datacenter list.
  expect(resolveRegionToDatacenters('eu-west')).toContain('eu-west');
  expect(publicRegionForDatacenter('eu-west')).toBe('eu-west');
});

test('every preset self-references its own key (a host can register AS the region)', () => {
  // The installer tags new hosts with the PUBLIC region (e.g. eu-west), so the
  // scheduler's `region = ANY(datacenters)` filter only matches if each region
  // pools its own key. This is the invariant that makes preset-registration
  // work — a region added WITHOUT it would silently place nothing.
  for (const { key, datacenters } of listRegions()) {
    expect(datacenters, `region ${key} must self-reference so preset-tagged hosts place`).toContain(key);
  }
});

test('the removed fictional datacenters are gone and stay gone', () => {
  // waw-3 / pl-waw / per-DC zone codes never had a host — guard against a
  // silent reintroduction of slop into the placement map.
  for (const ghost of ['waw-3', 'pl-waw', 'pl-waw-1', 'fr-par-1', 'fr-par-3', 'nl-ams-1']) {
    expect(isKnownDatacenter(ghost), `${ghost} is fiction — must not be a known datacenter`).toBe(false);
    expect(resolveRegionToDatacenters(ghost), `${ghost} must not resolve to a placement set`).toBeNull();
  }
});

test('the two launch presets exist with stable keys + labels', () => {
  const byKey = Object.fromEntries(listRegions().map((r) => [r.key, r.label]));
  expect(byKey['eu-west']).toBe('EU West');
  expect(byKey['us-east']).toBe('US East');   // the ready-to-arm EU→US expansion preset
});

test('every real host datacenter + preset key maps back to its public region', () => {
  expect(publicRegionForDatacenter('fr-par')).toBe('eu-west');   // dev box
  expect(publicRegionForDatacenter('nl-ams')).toBe('eu-west');   // prod cluster
  expect(publicRegionForDatacenter('eu-west')).toBe('eu-west');  // preset-tagged host
  expect(publicRegionForDatacenter('us-east')).toBe('us-east');
});

test('installer /install.sh defaults new hosts to a real public-region preset', () => {
  // Reads the install script embedded in server.ts and asserts every PT_REGION
  // default it hardcodes is a VALID public region — the exact class of bug this
  // change fixed (hosts silently defaulting to the fictional fr-par DC). Pure
  // text read of the sibling module; no app boot.
  const src = readFileSync(`${import.meta.dir}/server.ts`, 'utf8');
  const defaults = [...src.matchAll(/PT_REGION:-([a-z0-9-]+)/g)].map((m) => m[1]);
  expect(defaults.length, 'expected the install script to hardcode a PT_REGION default').toBeGreaterThan(0);
  for (const d of defaults) {
    expect(isPublicRegion(d), `installer default region '${d}' is not a public-region preset`).toBe(true);
  }
});
