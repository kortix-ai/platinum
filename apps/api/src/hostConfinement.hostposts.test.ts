// Every /internal/hosts/… path the host-agent actually POSTs must be on the
// confinement allowlist.
//
// This guard exists because the failure it catches is silent at BOTH ends. A
// host credential that hits an unlisted path gets a 403 from the global auth
// middleware before the route ever runs, and every one of these calls is
// best-effort by design — the host logs the rejection and carries on, because a
// failed report must not turn a completed teardown into a failed command. So the
// CP records nothing, no alert fires, and the only symptom is a user eventually
// asking why their sandbox came back empty.
//
// That is not hypothetical: `no-stop-snapshot` shipped with its route, its event
// kind, its audit exemption and its tests, and without its allowlist line — so
// it answered 403 on every call and reported nothing at all, until a live stop on
// the dev host surfaced `{"error":"forbidden","code":"host_credential_confined"}`
// in the journal.
//
// Derived from the Go source rather than hand-listed, so a new reporter is
// covered the moment someone writes it.
import { test, expect, describe } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hostConfinementDenial } from './hostConfinement';

const HOST_AGENT_DIR = join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent');

/** A host credential, shaped as authenticateRequest builds one. */
const HOST_AUTH = { role: 'host', hostId: 'host_abc', scopes: ['host'] } as any;

/**
 * Every `/internal/hosts/%s/...` format string the agent hands to postJSON,
 * with Go's verbs replaced by concrete segments.
 */
function hostPostedPaths(): { path: string; file: string; vol?: boolean }[] {
  const out: { path: string; file: string; vol?: boolean }[] = [];
  for (const f of readdirSync(HOST_AGENT_DIR)) {
    if (!f.endsWith('.go') || f.endsWith('_test.go')) continue;
    const src = readFileSync(join(HOST_AGENT_DIR, f), 'utf8');
    for (const m of src.matchAll(/"(\/internal\/[A-Za-z0-9_\-/%.]*)"/g)) {
      const raw = m[1];
      if (!raw.startsWith('/internal/')) continue;
      // A literal ending in '/' is a PREFIX the agent concatenates onto, not a
      // path it posts (egress.go builds one that way). Scanning string literals
      // cannot see the finished URL, so skip the fragment rather than assert on
      // a path that is never actually requested.
      if (raw.endsWith('/')) continue;
      // %s / %d stand in for ids the agent interpolates.
      const path = raw.replace(/%[sdv]/g, 'x1');
      out.push({ path, file: f });
    }
    // The volume control-plane client builds its paths with volPath("…")
    // (vol_cp.go): /internal/hosts/<id>/vol/<rel>. A literal scan never saw
    // them, which is how a new vold route shipped 403-ed (2026-10-27,
    // vol/commits/:id/index).
    for (const m of src.matchAll(/volPath\("([A-Za-z0-9_\-/%.]+)"/g)) {
      out.push({ path: `/internal/hosts/x1/vol/${m[1]!.replace(/%[sdv]/g, 'x1')}`, file: f, vol: true });
    }
  }
  return out;
}

describe('the host-agent can reach every endpoint it posts to', () => {
  const posted = hostPostedPaths();

  test('the scan actually found the agent source', () => {
    // If this ever goes to zero the whole file silently passes, which would be
    // worse than no test at all.
    expect(posted.length, `no /internal/ paths found under ${HOST_AGENT_DIR}`).toBeGreaterThan(5);
  });

  const seen = new Set<string>();
  for (const { path, file, vol } of posted) {
    if (seen.has(path)) continue;
    seen.add(path);
    test(`${path} (${file}) is allowlisted for a host credential`, () => {
      // A vol route is a GET or a POST (the client has both); either listed is enough.
      const denial = vol && hostConfinementDenial(HOST_AUTH, 'GET', path) === null ? null : hostConfinementDenial(HOST_AUTH, 'POST', path);
      expect(
        denial,
        `the host-agent POSTs ${path} (${file}) but hostConfinement.ts does not allow it — `
        + 'the middleware will 403 it, the agent will log and continue, and the feature is dead in production',
      ).toBeNull();
    });
  }
});

describe('the allowlist is still a deny-by-default list', () => {
  test('an unlisted internal path is refused', () => {
    expect(hostConfinementDenial(HOST_AUTH, 'POST', '/internal/hosts/host_abc/not-a-real-endpoint')).not.toBeNull();
  });

  test('a tenant path is refused', () => {
    // The whole point of confinement: a machine credential on hardware running
    // untrusted guests must not be able to act on tenant resources.
    expect(hostConfinementDenial(HOST_AUTH, 'GET', '/v1/sandboxes')).not.toBeNull();
    expect(hostConfinementDenial(HOST_AUTH, 'POST', '/v1/orgs')).not.toBeNull();
  });

  test('a host may ask where the site it built goes, by POST only', () => {
    expect(hostConfinementDenial(HOST_AUTH, 'POST', '/internal/hosts/host_abc/build-folder')).toBeNull();
    expect(hostConfinementDenial(HOST_AUTH, 'GET', '/internal/hosts/host_abc/build-folder')).not.toBeNull();
  });

  test('the volume routes vold builds from a prefix are allowed, each for its one method', () => {
    // vol_cp.go joins "/internal/hosts/%s/vol/" with a format per call, so the
    // literal scan above never sees these paths.
    const base = '/internal/hosts/host_abc/vol';
    const posts = ['intents', 'intents/vi_1/release', 'commits', 'mounts/vm_1/report', 'mounts/vm_1/ext4-features', 'merges/complete', 'merges/cmd_1/extend',
      'commits/vc_1/meta-flushed', 'blocks/flushed'];
    for (const p of posts) {
      expect(hostConfinementDenial(HOST_AUTH, 'POST', `${base}/${p}`), p).toBeNull();
      expect(hostConfinementDenial(HOST_AUTH, 'GET', `${base}/${p}`), p).not.toBeNull();
    }
    for (const kind of ['image', 'index', 'maps', 'idx']) {
      expect(hostConfinementDenial(HOST_AUTH, 'GET', `${base}/meta/${kind}/${'a'.repeat(64)}`)).toBeNull();
      expect(hostConfinementDenial(HOST_AUTH, 'POST', `${base}/meta/${kind}/${'a'.repeat(64)}`)).not.toBeNull();
    }
    expect(hostConfinementDenial(HOST_AUTH, 'GET', `${base}/mounts/vm_1/head`)).toBeNull();
  });

  test('the two degradation reporters are allowed, and only for POST', () => {
    const base = '/internal/hosts/host_abc/sandboxes/sbx_1';
    for (const ep of ['no-stop-snapshot', 'prefault-ram-discarded']) {
      expect(hostConfinementDenial(HOST_AUTH, 'POST', `${base}/${ep}`)).toBeNull();
      expect(hostConfinementDenial(HOST_AUTH, 'GET', `${base}/${ep}`)).not.toBeNull();
    }
  });

  test('the claimed-guest-IP reporter is allowed, and only for POST', () => {
    // network.go builds "/internal/hosts/"+hostID+"/claimed-ips" by
    // concatenation, so the literal scan above never sees it (the
    // "/internal/hosts/" fragment ends in '/' and is skipped). #1533 shipped this
    // reporter WITHOUT its allowlist line and it 403'd every guest-IP
    // reconciliation in prod — the same silent failure as no-stop-snapshot — so
    // assert it explicitly, the way the vol and degradation routes are.
    expect(hostConfinementDenial(HOST_AUTH, 'POST', '/internal/hosts/host_abc/claimed-ips')).toBeNull();
    expect(hostConfinementDenial(HOST_AUTH, 'GET', '/internal/hosts/host_abc/claimed-ips')).not.toBeNull();
  });
});
