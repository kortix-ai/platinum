// Preview URLs carry the PUBLIC region as a DNS label:
//   <port>-<shortid>.<region>.sbx.platinum.dev
//
// WHY THE LABEL EXISTS
// Without it, DNS cannot tell which control plane owns a sandbox, so a US
// preview arriving at EU DNS must be resolved and proxied back across the
// Atlantic (~87 ms each way) — for every URL ever issued in the flat shape,
// forever. URLs handed to customers are permanent, which is why this had to
// land before Kortix traffic rather than after.
//
// WHY *PUBLIC* REGION AND NOT THE DATACENTER
// sandboxes.region stores the DATACENTER (nl-ams). The public region (eu-west)
// spans several DCs — regions.ts: "public region (eu-west) → datacenters
// (eu-west, fr-par, nl-ams)". Labelling with the DC would change a sandbox's
// public URL when it moved between fr-par and nl-ams inside one region. The
// read path already does this translation (toApi: region = public, datacenter =
// the column), and the URL must agree with it.
//
// WHY THIS IS SAFE FOR EXISTING URLS
// Both parsers read ONLY the first label:
//   - CP:   matchSandboxHost  (sandboxProxy.ts) — first label + domain suffix
//   - edge: parseHost         (apps/edge/src/server.ts) — first label only
// so flat URLs issued before this keep resolving. Verified on prod before the
// switch: the same sandbox served on both shapes.

import { describe, test, expect, beforeEach } from 'bun:test';
import { publicRegionForDatacenter, isPublicRegion } from '../regions';

// sandboxProxy captures SBX_DOMAIN from the environment at MODULE LOAD, and
// matchSandboxHost returns null for everything when it is empty. Set it before
// the import or this file passes vacuously in any environment that does not
// define it — which is exactly what happened in CI on the first run: the three
// positive assertions failed and the two "is rejected" ones passed for the
// wrong reason.
process.env.PT_SBX_DOMAIN ??= 'sbx.platinum.dev';
const { matchSandboxHost, __resetSbxDomainForTests } = await import('../sandboxProxy');
// The module memoises the domain on first USE. Under `bun test` every file
// shares a process, so another file may already have called into it before this
// one set the env — reset the memo so the value above is the one in effect.
__resetSbxDomainForTests();

// …and re-assert per TEST, not only at import.
//
// Module-level setup runs during collection; the tests run later. appRoute
// .orgscope.int.test.ts HARD-ASSIGNS PT_SBX_DOMAIN='orgscope.test' (it must —
// its assertions are written against that domain), so the `??=` above sees a
// value already present, keeps it, and every host below stops matching. Stating
// the requirement per test makes the two suites independent of collection order
// instead of one silently deciding the domain for the other.
beforeEach(() => {
  process.env.PT_SBX_DOMAIN = 'sbx.platinum.dev';
  __resetSbxDomainForTests();
});

/** Exactly the construction exposePorts performs. */
function previewHost(port: number, sbxId: string, datacenter: string | null): string {
  const shortId = sbxId.replace(/^sbx_/, '').toLowerCase();
  const resolved = publicRegionForDatacenter(datacenter ?? null);
  const pub = resolved && isPublicRegion(resolved) ? resolved : null;
  return `${port}-${shortId}${pub ? `.${pub}` : ''}.sbx.platinum.dev`;
}

const SBX = 'sbx_01KZ420J99G3AJYVT1HP0KKYSS';
const SHORT = '01kz420j99g3ajyvt1hp0kkyss';

describe('preview URL carries the public region', () => {
  test('a nl-ams sandbox is labelled eu-west, NOT nl-ams', () => {
    // The trap: nl-ams is the datacenter stored on the row. Emitting it here
    // would pin a public URL to a DC.
    const host = previewHost(8300, SBX, 'nl-ams');
    expect(host).toBe(`8300-${SHORT}.eu-west.sbx.platinum.dev`);
    expect(host).not.toContain('nl-ams');
  });

  test('every datacenter in a region produces the SAME url label', () => {
    // This is the property that makes the URL stable: a sandbox moving between
    // DCs inside one public region keeps its address.
    const a = previewHost(8300, SBX, 'nl-ams');
    const b = previewHost(8300, SBX, 'fr-par');
    expect(a).toBe(b);
  });

  test('a sandbox with no region falls back to the flat shape', () => {
    // An unplaced box still has to get a usable URL rather than "..null..".
    const host = previewHost(8300, SBX, null);
    expect(host).toBe(`8300-${SHORT}.sbx.platinum.dev`);
    expect(host).not.toContain('..');
  });

  test('an unknown datacenter falls back to flat rather than inventing a label', () => {
    // Minting `.garbage.sbx.platinum.dev` would resolve nowhere — no DNS record
    // exists for it. Flat still works, so degrade to flat.
    expect(previewHost(8300, SBX, 'not-a-real-dc')).toBe(`8300-${SHORT}.sbx.platinum.dev`);
  });
});

describe('both shapes still route (no migration needed)', () => {
  test('the matcher is actually configured (guards against vacuous passes)', () => {
    // Every assertion below compares against null, so an unconfigured
    // SBX_DOMAIN would make the negative cases pass for the wrong reason.
    expect(matchSandboxHost(`8300-${SHORT}.sbx.platinum.dev`)).not.toBeNull();
  });

  const cases: Array<[string, string]> = [
    ['flat (issued before this change)', `8300-${SHORT}.sbx.platinum.dev`],
    ['regional (issued now)', `8300-${SHORT}.eu-west.sbx.platinum.dev`],
  ];
  for (const [name, host] of cases) {
    test(`${name} parses to the same port + sandbox`, () => {
      const m = matchSandboxHost(host);
      expect(m).not.toBeNull();
      expect(m!.port).toBe(8300);
      expect(m!.shortId).toBe(SHORT);
    });
  }

  test('a future region label routes without any parser change', () => {
    // The whole point: standing up us-east needs DNS + a Caddy block, not a
    // code change on the request path.
    const m = matchSandboxHost(`3000-${SHORT}.us-east.sbx.platinum.dev`);
    expect(m).not.toBeNull();
    expect(m!.port).toBe(3000);
    expect(m!.shortId).toBe(SHORT);
  });

  test('a hostname outside the sandbox domain is still rejected', () => {
    expect(matchSandboxHost(`8300-${SHORT}.eu-west.evil.example.com`)).toBeNull();
  });

  test('a malformed first label is still rejected in the regional shape', () => {
    expect(matchSandboxHost('notaport-abc.eu-west.sbx.platinum.dev')).toBeNull();
    expect(matchSandboxHost('99999-abc.eu-west.sbx.platinum.dev')).toBeNull();
  });
});
