// The real vsockProxyTLSOpts against a real bundle file (PT_VSOCK_PROXY_CA is read at import, so it is set first).
import { expect, test } from 'bun:test';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pt-vsock-ca-real-'));
const file = join(dir, 'vsock-ca.pem');
writeFileSync(file, 'CERT-A\n'); utimesSync(file, 1_700_000_000, 1_700_000_000);
process.env.PT_VSOCK_PROXY_CA = file;
const m = await import('./invmAgent');

test('a bundle synced in from the other control-plane node is trusted without a restart', async () => {
  const realNow = Date.now; let t = realNow();
  Date.now = () => t;
  try {
    expect((await m.vsockProxyTLSOpts())?.ca?.toString()).toBe('CERT-A\n');
    writeFileSync(file, 'CERT-A\nCERT-B\n'); utimesSync(file, 1_700_000_100, 1_700_000_100);
    expect((await m.vsockProxyTLSOpts())?.ca?.toString()).toBe('CERT-A\n');   // inside the 10 s window
    t += 10_001;
    expect((await m.vsockProxyTLSOpts())?.ca?.toString()).toBe('CERT-A\nCERT-B\n');
    // A sync caught mid-write (empty file): the trusted bundle stays.
    writeFileSync(file, ''); utimesSync(file, 1_700_000_200, 1_700_000_200);
    t += 10_001;
    expect((await m.vsockProxyTLSOpts())?.ca?.toString()).toBe('CERT-A\nCERT-B\n');
    // Concurrent callers during a reload all get a bundle, never undefined.
    writeFileSync(file, 'CERT-A\nCERT-B\nCERT-C\n'); utimesSync(file, 1_700_000_300, 1_700_000_300);
    t += 10_001;
    const all = await Promise.all(Array.from({ length: 20 }, () => m.vsockProxyTLSOpts()));
    expect(all.every((o) => !!o?.ca)).toBe(true);
    expect((await m.vsockProxyTLSOpts())?.ca?.toString()).toBe('CERT-A\nCERT-B\nCERT-C\n');
  } finally { Date.now = realNow; }
});
