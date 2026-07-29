// Guard: the CP deploy must apply DB migrations BEFORE the blue-green swap.
//
// The control plane deploys code-first (push-to-main → infra/deploy-bundle.sh).
// The swap's health gate only probes /health, so a build that reads a column
// the DB doesn't have yet passes the gate and then 500s every real request
// (this is exactly how a missing `sandboxes.name` migration once took prod
// down). Migrations are expand-only, so running them before the swap is safe —
// the still-live old color tolerates additive columns. These guards lock that
// ordering + fail-closed behaviour into the deploy script as source invariants.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DEPLOY = readFileSync(join(import.meta.dir, '../../../infra/deploy-bundle.sh'), 'utf8');

test('deploy runs the versioned migrator before cp-swap (expand-only ordering)', () => {
  // Match the actual command invocations, not the comment mentions of either.
  const migrateAt = DEPLOY.indexOf('bun src/db/migrate.ts');
  const swapAt    = DEPLOY.indexOf('bash /opt/platinum/infra/cp-swap.sh');
  expect(migrateAt, 'deploy-bundle.sh must run apps/api/src/db/migrate.ts').toBeGreaterThan(-1);
  expect(swapAt,    'deploy-bundle.sh must invoke cp-swap.sh').toBeGreaterThan(-1);
  expect(migrateAt < swapAt, 'migrate MUST run before the blue-green swap').toBe(true);
});

test('the migrate step does not swallow failures (set -e aborts the deploy)', () => {
  const line = DEPLOY.split('\n').find((l) => l.includes('bun src/db/migrate.ts')) ?? '';
  expect(line.length, 'migrate invocation line must exist').toBeGreaterThan(0);
  // No `|| true` / `|| echo` escape hatch — a failed migration has to abort the
  // deploy so schema-broken code never reaches the swap.
  expect(/\|\|\s*(true|echo|:)/.test(line)).toBe(false);
});

test('migrate resolves DATABASE_URL from the systemd env file (with a live-process fallback)', () => {
  const envFileLookupAt = DEPLOY.indexOf("grep -m1 '^DATABASE_URL=' /etc/platinum.env");
  const liveProcessLookupAt = DEPLOY.indexOf("grep -m1 '^DATABASE_URL='", envFileLookupAt + 1);
  expect(envFileLookupAt, 'deploy must read the just-rendered release env').toBeGreaterThan(-1);
  expect(liveProcessLookupAt, 'deploy must retain a live-process fallback for legacy boxes').toBeGreaterThan(-1);
  expect(
    envFileLookupAt < liveProcessLookupAt,
    'the incoming release env must win over stale blue/green process credentials',
  ).toBe(true);
  // Fail loud if it can't find a DB url rather than silently skipping migrations.
  expect(/cannot resolve DATABASE_URL/i.test(DEPLOY)).toBe(true);
});

test('operational migrations use the owner role for a loopback PostgreSQL database', () => {
  expect(DEPLOY.includes('127.0.0.1|localhost|::1')).toBe(true);
  expect(DEPLOY.includes('runuser -u postgres -- psql')).toBe(true);
  expect(DEPLOY.includes('"\\${PT_PSQL[@]}" -v ON_ERROR_STOP=1')).toBe(true);
});

test('remote operational migrations install the PostgreSQL client when missing', () => {
  const remoteCaseAt = DEPLOY.indexOf('installing PostgreSQL client for remote operational migrations');
  const clientCheckAt = DEPLOY.lastIndexOf('command -v psql', remoteCaseAt);
  const installAt = DEPLOY.indexOf('apt-get install -y -qq postgresql-client', remoteCaseAt);
  const remotePsqlAt = DEPLOY.indexOf('PT_PSQL=(psql', remoteCaseAt);

  expect(clientCheckAt, 'remote DB branch must probe for psql').toBeGreaterThan(-1);
  expect(installAt, 'remote DB branch must reconcile the client package').toBeGreaterThan(-1);
  expect(remotePsqlAt, 'remote DB branch must invoke psql after reconciliation').toBeGreaterThan(-1);
  expect(clientCheckAt < installAt && installAt < remotePsqlAt).toBe(true);
});
