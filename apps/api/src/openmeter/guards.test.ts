// Structural guards. These assert things about the SOURCE of this integration
// rather than its behaviour, because the properties they protect are ones a
// reasonable-looking future edit would quietly break.

import { describe, test, expect } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dir);
const sources = readdirSync(DIR).filter(f => f.endsWith('.ts') && !f.includes('.test.'));
const read = (f: string) => readFileSync(join(DIR, f), 'utf8');
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('shadow export source guards', () => {
  test('no module reads the raw billing_events table directly', () => {
    // Readers must go through the canonical union, which excludes the receipt
    // rows that also have a raw row. A reader on the raw table alone reports
    // zero once that sink is off, and two readers disagreeing about one
    // customer's usage is worse than either number on its own.
    const offenders = sources.filter(f => /FROM\s+billing_events/i.test(stripComments(read(f))));
    expect(offenders).toEqual([]);
  });

  test('no module writes to a billing money table', () => {
    // Shadow metering observes. It must never be able to move money, and the
    // cheapest way to keep that true is for the words not to appear.
    const money = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(credit_ledger|billing_usage_period_org|billing_usage_period_user|billing_events|billing_request_watermarks)\b/i;
    const offenders = sources.filter(f => money.test(stripComments(read(f))));
    expect(offenders).toEqual([]);
  });

  test('no module imports the credit or billing engine', () => {
    const offenders = sources.filter(f => /from\s+'\.\.\/(billing|credits|billingGuard|spendLimits|userSpendLimits)'/.test(read(f)));
    expect(offenders).toEqual([]);
  });

  test('the contract carries no pricing, wallet, credential or personal field', () => {
    // A forbidden name reaching a payload is the failure this guards. The list
    // is deliberately broad; a legitimate new field should not resemble any of
    // these words.
    const banned = ['unit_price', 'price_micros', 'micros', 'wallet', 'credit', 'ledger',
      'balance', 'stripe', 'secret', 'api_key', 'apikey', 'password', 'email',
      'cookie', 'authorization', 'request_body', 'response_body'];
    const contract = stripComments(read('contract.ts'));
    // Only the literal payload construction matters, not surrounding prose.
    const dataBlock = contract.slice(contract.indexOf('data: Object.freeze({'), contract.indexOf('}),\n  }) as UsageCloudEvent'));
    const found = banned.filter(b => dataBlock.toLowerCase().includes(b));
    expect(found).toEqual([]);
  });

  test('the gauge block is fleet totals and carries no per-tenant field', () => {
    // A metric labelled by organization, user or sandbox is unbounded
    // cardinality and publishes the customer list into the metrics backend.
    //
    // THE ANCHORS ARE ASSERTED FIRST, and that is the point. This slice used to
    // end at a string that no longer appeared in the file, so `indexOf` returned
    // -1, the slice ran to the end of the module, and the guard was reading the
    // reconciliation log line -- a guard that silently changes what it inspects
    // when the file is edited is the same failure mode it exists to catch.
    const runtime = stripComments(read('runtime.ts'));
    const from = runtime.indexOf('const gauges = {');
    const to = runtime.indexOf('export function usageExportDiagnostics');
    expect(from).toBeGreaterThanOrEqual(0);
    expect(to).toBeGreaterThan(from);
    const gaugeBlock = runtime.slice(from, to);
    for (const label of ['org', 'user', 'sandbox', 'tenant', 'customer']) {
      expect(gaugeBlock.toLowerCase()).not.toContain(label);
    }
  });

  test('every exported usage-export metric line uses a fixed, non-tenant label set', () => {
    // The guard above inspects the source of the gauges. This one inspects what
    // is actually SERVED, which is the thing an operator's metrics backend
    // stores -- and it is the only place a label can be introduced.
    const server = readFileSync(join(DIR, '..', 'server.ts'), 'utf8');
    const lines = server.split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('`platinum_usage_export_'));
    // If the metrics ever stop being emitted at all, this guard must fail
    // rather than pass vacuously.
    expect(lines.length).toBeGreaterThan(10);
    // Closed set. A new label name has to be added here deliberately, and a
    // reviewer then has to say out loud that its values are bounded.
    const ALLOWED: Record<string, string[]> = {
      state: ['pending', 'quarantined'],
      gate: ['capture', 'delivery', 'reconcile'],
      part: ['sampler', 'exporter'],
      outcome: ['delivered', 'quarantined', 'attempted', 'failed', 'pruned', 'errors', 'budget_exhausted'],
      status: ['match', 'mismatch', 'gap', 'pending'],
    };
    for (const line of lines) {
      // Anchored on the metric NAME, so `${...}` interpolations further along
      // the line are not mistaken for a label set.
      const labels = line.match(/^`platinum_usage_export_[a-z_]+\{([^}]*)\}/);
      if (!labels) continue;
      for (const pair of labels[1]!.split(',')) {
        const m = pair.match(/^\s*([a-z_]+)\s*=\s*"([^"]*)"\s*$/);
        expect(m).not.toBeNull();
        const [, name, value] = m!;
        expect(Object.keys(ALLOWED)).toContain(name!);
        expect(ALLOWED[name!]).toContain(value!);
      }
    }
  });

  test('the reconciliation sweep keeps identifiers out of its counters', () => {
    // Organization ids DO belong in the sweep's diagnostics and in its log
    // line: an operator cannot act on "one period disagrees" without knowing
    // which. What they must never reach is a metric. The totals structure is
    // therefore a closed four-key record, asserted here so widening it to a
    // per-organization map becomes a deliberate, visible edit.
    const sweep = stripComments(read('reconcileSweep.ts'));
    const totalsType = sweep.slice(sweep.indexOf('export type SweepResult'), sweep.indexOf('export type SweepConfig'));
    expect(totalsType).toContain('totals: Record<ParityStatus, number>');
    expect(totalsType).not.toMatch(/Record<\s*string\s*,/);
  });

  test('the claim locks on the same condition it selects on', () => {
    // `due` is evaluated from the statement's snapshot; the locking subquery
    // re-reads whatever version is current once it has the lock. Without its
    // own copy of the condition it can lock -- and hand out -- a row another
    // exporter claimed in the interval, whose lease is live and whose payload
    // is already on the wire. The two halves have to agree about the same
    // version of the row, so the condition appears twice on purpose and a
    // tidying edit that removes the second copy must fail here.
    const exporter = stripComments(read('exporter.ts'));
    const claim = exporter.slice(exporter.indexOf('export async function claimBatch'),
                                 exporter.indexOf('export async function sendBatch'));
    expect(claim.length).toBeGreaterThan(0);
    const locking = claim.slice(claim.indexOf('FOR UPDATE SKIP LOCKED') - 400, claim.indexOf('FOR UPDATE SKIP LOCKED'));
    expect(locking).toContain("state = 'pending'");
    expect(locking).toContain("state = 'delivering'");
    expect(locking).toContain('lease_expires_at < now()');
  });

  test('retention can never delete an undelivered or quarantined row', () => {
    // The one statement that removes rows must be anchored on the delivered
    // state. A predicate that widened -- or a second DELETE that did not carry
    // it -- would turn retention into silent usage loss, which is the exact
    // failure the whole integration exists to detect.
    const retention = stripComments(read('retention.ts'));
    const deletes = retention.match(/DELETE\s+FROM\s+billing_usage_outbox/gi) ?? [];
    expect(deletes.length).toBe(1);
    expect(retention).toContain("WHERE state = 'delivered'");
    for (const forbidden of ["state = 'pending'", "state = 'delivering'", "state = 'quarantined'"]) {
      expect(retention).not.toContain(forbidden);
    }
  });

  test('the ceiling sampler is started outside the leader block', () => {
    // The backlog ceiling is enforced from module memory in whichever process
    // is settling. Started under the leader it protects only the leader, and
    // every follower -- and both halves of a blue-green swap -- capture with no
    // ceiling at all.
    const server = readFileSync(join(DIR, '..', 'server.ts'), 'utf8');
    const call = server.indexOf('startBacklogSampler(');
    const leaderBlock = server.indexOf('globalLeader.runAsLeader(');
    expect(call).toBeGreaterThanOrEqual(0);
    expect(leaderBlock).toBeGreaterThanOrEqual(0);
    expect(call).toBeLessThan(leaderBlock);
  });

  test('capture issues at most one statement per settlement, in each mode', () => {
    // The budget inside the settlement transaction is the whole reason this is
    // safe to run there. Counting statements is crude but it fails loudly if
    // someone adds a lookup, a count, or a savepoint.
    const capture = stripComments(read('capture.ts'));
    const body = capture.slice(capture.indexOf('export async function recordUsageOutbox'));
    const statements = (body.match(/tx\.(execute|insert|select|update|delete)\s*\(/g) ?? []).length;
    // One for the shed path, one for the capture path. The two are exclusive.
    expect(statements).toBe(2);
    expect(body).not.toContain('SAVEPOINT');
    expect(body).not.toContain('try {');
  });

  test('the capture flag is read outside the transaction, never inside it', () => {
    const capture = stripComments(read('capture.ts'));
    const body = capture.slice(capture.indexOf('export async function recordUsageOutbox'));
    // A flag read inside the tx would let a mid-flight flip make one attempt of
    // a retried settlement disagree with the next.
    expect(body).not.toContain('cfgBool');
  });
});
