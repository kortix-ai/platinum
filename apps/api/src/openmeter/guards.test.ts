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

  test('metrics are fleet totals and carry no per-tenant label', () => {
    // A metric labelled by organization, user or sandbox is unbounded
    // cardinality and publishes the customer list into the metrics backend.
    const runtime = stripComments(read('runtime.ts'));
    const gaugeBlock = runtime.slice(runtime.indexOf('const gauges'), runtime.indexOf('export const usageExportDiagnostics'));
    for (const label of ['org', 'user', 'sandbox', 'tenant', 'customer']) {
      expect(gaugeBlock.toLowerCase()).not.toContain(label);
    }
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
