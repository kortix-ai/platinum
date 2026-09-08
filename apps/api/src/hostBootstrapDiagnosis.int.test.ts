// A refused host bootstrap token has to say WHY.
//
// The add-host flow hands the operator a single-use, short-lived token. When it
// is spent or expired the host-agent gets a bare `401 unauthorized` from the
// auth middleware and prints that same line on every restart, forever:
//
//   ALERT where=register err=status=401 body={"error":"unauthorized"}
//
// Observed on a real host whose api-key file was gone and whose install token
// had long since been consumed — an unbounded crash-loop with nothing anywhere
// telling the operator to mint a new token. The good message DOES exist
// (bootstrapClaimDenied's 409 explains the revoke-and-reinstall path) but it is
// in the /register HANDLER, which a token that cannot authenticate never
// reaches.
import { expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { classifyBootstrapToken } from './auth';
import { sha256Hex } from './crypto';

const pg = intPg(2);
afterAll(async () => { await pg.end(); });

const TAG = `bhboot_${process.pid}`;
async function seed(id: string, token: string, opts: { usedAt?: Date | null; expiresAt?: Date } = {}) {
  await pg`INSERT INTO host_bootstrap_tokens (id, token_hash, created_by, expires_at, used_at, created_at)
           VALUES (${id}, ${await sha256Hex(token)}, 'bh-test',
                   ${opts.expiresAt ?? new Date(Date.now() + 3_600_000)},
                   ${opts.usedAt ?? null}, now())
           ON CONFLICT (id) DO UPDATE SET token_hash = EXCLUDED.token_hash,
             expires_at = EXCLUDED.expires_at, used_at = EXCLUDED.used_at`;
}
const cleanup = () => pg`DELETE FROM host_bootstrap_tokens WHERE id LIKE ${TAG + '%'}`;

dbTest('a CONSUMED bootstrap token says so, and names the recovery', async () => {
  const token = `htok_${TAG}_used`;
  await seed(`${TAG}_a`, token, { usedAt: new Date() });
  try {
    const why = await classifyBootstrapToken(token);
    expect(why?.reason).toBe('used');
    // The operator must learn three things: it is single-use, what to do about
    // the host's existing credential, and where the new token comes from.
    expect(why!.hint).toContain('single-use');
    expect(why!.hint).toContain('revoke');
    expect(why!.hint).toContain('Add host');
  } finally { await cleanup(); }
});

dbTest('an EXPIRED bootstrap token says so, with the instant it died', async () => {
  const token = `htok_${TAG}_exp`;
  const expiresAt = new Date(Date.now() - 60_000);
  await seed(`${TAG}_b`, token, { expiresAt });
  try {
    const why = await classifyBootstrapToken(token);
    expect(why?.reason).toBe('expired');
    expect(why!.hint).toContain(expiresAt.toISOString());
  } finally { await cleanup(); }
});

dbTest('an UNRECOGNISED bootstrap token is named as such', async () => {
  const why = await classifyBootstrapToken(`htok_${TAG}_nosuch`);
  expect(why?.reason).toBe('unknown');
});

dbTest('a VALID unused token is not classified — the refusal came from elsewhere', async () => {
  const token = `htok_${TAG}_ok`;
  await seed(`${TAG}_c`, token, {});
  try {
    expect(await classifyBootstrapToken(token)).toBeNull();
  } finally { await cleanup(); }
});

// Ordinary credentials must keep their generic 401. A tenant api key is guessable
// in a way a 128-bit bootstrap secret is not, so it gets no oracle.
dbTest('a non-bootstrap credential is never classified', async () => {
  for (const t of ['pt_live_abc_def', 'ctok_something', 'dev_admin_token_change_me', '']) {
    expect(await classifyBootstrapToken(t), `${t} must not be classified`).toBeNull();
  }
});

dbTest('the auth middleware returns the reason, and only for bootstrap tokens', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const mw = src.slice(src.indexOf('const authMiddleware'));
  const body = mw.slice(0, mw.indexOf('\n};\n'));
  expect(body).toContain('classifyBootstrapToken');
  expect(body).toContain("bearer?.startsWith('htok_')");
  // The generic answer must still be the fallback for everything else.
  expect(body).toContain("return c.json({ error: 'unauthorized' }, 401);");
  // A classifier failure must not turn a 401 into a 500.
  expect(body).toContain('.catch(() => null)');
});

// The two defects review found in the first cut of this change, pinned.
dbTest('the diagnostic lookup holds an auth slot, like every other credential read', async () => {
  const src = await Bun.file(new URL('./auth.ts', import.meta.url)).text();
  const fn = src.slice(src.indexOf('export async function classifyBootstrapToken'));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 3);
  // A second DB round trip on a path an UNAUTHENTICATED caller controls. Outside
  // the limiter it would be auth-lane database work nothing counted.
  expect(body).toContain("withAuthSlot('internal'");
  expect(body.indexOf("withAuthSlot('internal'")).toBeLessThan(body.indexOf('db.select'));
});

dbTest('the middleware parses the bearer exactly as the real authenticator does', async () => {
  const auth = await Bun.file(new URL('./auth.ts', import.meta.url)).text();
  const server = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  // authenticateRequest is the authority; a looser parser here would describe
  // tokens the authenticator never even looked at.
  expect(auth).toContain("authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined");
  const mw = server.slice(server.indexOf('const authMiddleware'));
  const body = mw.slice(0, mw.indexOf('\n};\n'));
  expect(body).toContain("authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : undefined");
  expect(/\/\^Bearer\\s\+\/i/.test(body), 'no case-insensitive bearer regex').toBe(false);
  expect(body).toContain("bearer?.startsWith('htok_')");
});
