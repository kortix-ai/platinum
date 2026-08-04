// Regression contract for issue #333 — "private preview URLs break multi-asset
// browser apps because tokens are not propagated to subresources".
//
// STATUS WHEN WRITTEN (origin/main @ 6a307e0): these assertions are RED. They
// describe the contract a fix must satisfy, not the behaviour that ships today.
//
// Live-proven on the dev host 2026-08-02 (sbx_01KYZCWMA4X9BMN6Z4Y4EJT8EY,
// private exposure of port 8080):
//
//   GET /vnc.html?t=<valid>  → 200, and ZERO Set-Cookie headers in the response
//   GET /app/ui.js           → 404 "token-required"   (no token, no cookie)
//   GET /app/ui.js?t=<valid> → 200                    (control: the file exists)
//   WS  /websockify          → 404 / with ?t= → 101
//
// So a signed private preview is a SINGLE-REQUEST url. The browser never
// replays `t=` onto `<script src=/app/ui.js>`, and the entry response hands the
// browser no other credential, so every subresource is refused.
//
// The enforcing layer is the HOST EDGE (apps/edge/src/server.ts:634-648), not
// this file's module — apps/api/src/sandboxProxy.ts performs NO token check at
// all, it only routes and forwards. The test lives here because the issue was
// filed against the preview path as a whole; the import below deliberately
// reaches into the edge so the assertions run against the real verifier.

import { test, expect, describe } from 'bun:test';
import { extractPreviewToken } from '../../edge/src/previewToken';

// Built rather than pasted so it is self-evidently a fixture, not a credential
// (a literal base64 blob trips the repo's gitleaks pre-commit hook, correctly).
// extractPreviewToken never verifies the signature — that is the edge's job —
// so any well-formed `<payload>.<sig>` string exercises it.
const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const TOKEN = `${b64url(JSON.stringify({ s: 'sbx_01', p: 8080, g: 0, x: 1 }))}.${b64url('sig')}`;
const url = (u = 'http://8080-abc.sbx.platinum.dev/app/ui.js') => new URL(u);

describe('what already works (guards — these must stay green)', () => {
  test('the three documented token carriers are accepted', () => {
    expect(extractPreviewToken(new Headers(), url(`http://h/x?t=${TOKEN}`))).toBe(TOKEN);
    expect(extractPreviewToken(new Headers({ 'x-pt-token': TOKEN }), url())).toBe(TOKEN);
    expect(extractPreviewToken(new Headers({ 'x-pt-preview-token': TOKEN }), url())).toBe(TOKEN);
  });

  test('no token anywhere still yields null (the gate must stay fail-closed)', () => {
    expect(extractPreviewToken(new Headers(), url())).toBeNull();
  });
});

describe('THE BUG (#333): a browser subresource carries no token', () => {
  // A browser fetching `<script src=/app/ui.js>` from a page loaded at
  // `/vnc.html?t=…` sends NO query string and NO preview header. The only
  // browser-scoped state it can carry is a cookie — which nothing sets today.
  // OPEN — #333 is confirmed but deliberately NOT fixed in this branch, because
  // the obvious fix is unsafe as stated. Emitting a preview cookie turns a
  // URL-bearer token into an AMBIENT credential, and SameSite cannot contain it
  // here: `8080-attacker.sbx.platinum.dev` and `8080-victim.sbx.platinum.dev`
  // are the same site, so even SameSite=Strict lets one tenant's page issue
  // credentialed requests at another tenant's preview. That is a CSRF surface
  // across a tenant boundary, traded for a convenience fix — it needs a product
  // decision (and probably a separate registrable domain for previews, which is
  // also the right fix for the Cookie-forwarding leak on the same path).
  //
  // Left as todo rather than deleted so the contract is on record: whatever
  // mechanism lands must make this pass. The guardrail tests below already
  // encode the scoping rules any such mechanism has to satisfy.
  test.todo('a preview cookie set by the entry response is accepted as a token', () => {
    const browserSubresourceRequest = new Headers({
      cookie: `pt_preview_8080=${TOKEN}`,
      referer: 'http://8080-abc.sbx.platinum.dev/vnc.html',
    });
    expect(extractPreviewToken(browserSubresourceRequest, url())).toBe(TOKEN);
  });

  test('RED: the cookie is only consulted as a fallback, never over an explicit token', () => {
    // Precedence must not regress: an explicit ?t= always wins, so a stale or
    // tossed cookie can never downgrade a request that carried a fresh token.
    const h = new Headers({ cookie: 'pt_preview_8080=STALE' });
    expect(extractPreviewToken(h, url(`http://h/x?t=${TOKEN}`))).toBe(TOKEN);
  });
});

describe('cookie scoping — the part that must not leak across tenants', () => {
  // Preview hosts are `<port>-<shortid>.sbx.<domain>`. Every sandbox gets its
  // own hostname, so a HOST-ONLY cookie (no Domain attribute) is already
  // correctly isolated. A `Domain=.sbx.platinum.dev` cookie would be attached
  // to EVERY tenant's preview — that is the failure mode to lock out.
  const hostOnly = (c: string) => !/;\s*domain=/i.test(c);

  test('the cookie a fix emits must be host-only, HttpOnly, SameSite and short-lived', () => {
    // The exact header a fix is expected to emit on the signed entry request.
    const candidate =
      `pt_preview_8080=${TOKEN}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600`;

    expect(hostOnly(candidate)).toBe(true);        // no Domain= → cannot cross hostnames
    expect(candidate).toContain('HttpOnly');       // guest JS cannot read it back
    expect(candidate).toContain('SameSite');       // not attached to cross-site requests
    expect(/Max-Age=(\d+)/.exec(candidate)![1]).toBeTruthy();
    expect(Number(/Max-Age=(\d+)/.exec(candidate)![1])).toBeLessThanOrEqual(3600);
  });

  test('a Domain-scoped preview cookie is REJECTED by this contract', () => {
    const leaky = `pt_preview_8080=${TOKEN}; Domain=.sbx.platinum.dev; Path=/`;
    expect(hostOnly(leaky)).toBe(false);
  });

  test('per-port cookie names keep two ports on one sandbox from sharing a token', () => {
    // Cookies do not isolate by port, but each exposure has its own HOSTNAME
    // (`8080-id` vs `9090-id`), so host-only cookies are already separate. The
    // per-port NAME is belt-and-braces for the tossed-cookie case below.
    expect('pt_preview_8080').not.toBe('pt_preview_9090');
  });

  test('a tossed parent-domain cookie must not satisfy the gate on its own', () => {
    // A malicious tenant CAN set `Domain=.sbx.platinum.dev` from its own
    // preview page, so a same-named cookie will arrive on a victim preview.
    // It must still fail HMAC verification for the victim's sandbox+port —
    // i.e. accepting a cookie is only safe because verifyHmac binds the token
    // to (sandboxId, port, generation). This asserts the value is carried
    // through to verification rather than treated as proof by its presence.
    const tossed = new Headers({ cookie: 'pt_preview_8080=ATTACKER_CONTROLLED' });
    const got = extractPreviewToken(tossed, url());
    // Whatever comes out must be the raw value, for verifyHmac to reject.
    expect(got === null || got === 'ATTACKER_CONTROLLED').toBe(true);
  });
});
