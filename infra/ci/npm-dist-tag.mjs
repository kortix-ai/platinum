#!/usr/bin/env node
// The npm dist-tag a release publishes under (release-sdks.yml, "Pick the dist-tag").
//
//   node infra/ci/npm-dist-tag.mjs <package> <version>     prints the tag
//
// `npm publish` without --tag points `latest` at whatever it just published, so a
// fix on an older line (@platinum-dev/sdk 0.10.2 after 0.12.0) would become what
// `npm i @platinum-dev/sdk` installs. So:
//   latest           the version is the registry's latest or newer, or the package has
//                    no latest yet: exactly what a publish did before;
//   latest-<M>.<m>   the version is LOWER than the registry's latest: it goes on its own
//                    line's tag (latest-0.10), and `latest` stays where it was. A range
//                    such as ^0.10.1 still resolves to it.
// Not `v0.10`: npm refuses a tag that parses as a semver range ("Tag name must not be a
// valid SemVer range"), and v0.10 means >=0.10.0 <0.11.0. npm's own older lines are
// tagged the same way (latest-6, latest-7).
//
// The registry's latest is `npm view <package> dist-tags.latest`. A package npm has
// never seen (E404) has none. Any other failure to read it stops the release: guessing
// `latest` is how an older line would overwrite it.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Parsed X.Y.Z(-pre), or null. */
export function parse(v) {
  const m = SEMVER.exec(String(v ?? '').trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] } : null;
}

/** semver order: <0, 0, >0. A prerelease sorts before its release. */
export function compare(a, b) {
  const x = parse(a), y = parse(b);
  if (!x || !y) throw new Error(`not a semver version: ${!x ? a : b}`);
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] - y[k];
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) { if (+p !== +q) return +p - +q; continue; }
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** The tag for publishing `version` when the registry's latest is `latest` (null: none). */
export function distTag(version, latest) {
  const v = parse(version);
  if (!v) throw new Error(`not a semver version: ${version}`);
  if (!latest) return 'latest';
  return compare(version, latest) < 0 ? `latest-${v.major}.${v.minor}` : 'latest';
}

/** The registry's `latest` for a package: a version, or null when npm has never seen it. */
export function registryLatest(pkg, run = spawnSync) {
  const r = run('npm', ['view', pkg, 'dist-tags.latest', '--json'], { encoding: 'utf8' });
  if (r.error) throw new Error(`npm view ${pkg}: ${r.error.message}`);
  if (r.status !== 0) {
    if (/\bE404\b/.test(`${r.stdout}\n${r.stderr}`)) return null;
    throw new Error(`npm view ${pkg} failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
  }
  const out = (r.stdout || '').trim();
  if (!out) return null;
  const latest = JSON.parse(out);
  if (typeof latest !== 'string' || !parse(latest)) throw new Error(`npm view ${pkg}: unexpected dist-tags.latest ${out.slice(0, 100)}`);
  return latest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [pkg, version] = process.argv.slice(2);
  if (!pkg || !version) {
    console.error('usage: npm-dist-tag.mjs <package> <version>');
    process.exit(2);
  }
  try {
    const latest = registryLatest(pkg);
    const tag = distTag(version, latest);
    console.error(`${pkg}: registry latest ${latest ?? '(none)'}; ${version} publishes under '${tag}'`);
    console.log(tag);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
