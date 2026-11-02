import { expect, test } from 'bun:test';
import { coldPayloadFromRestore, isRestoreColdFallbackFailure } from './restoreColdFallback';

test('only post-launch restore failures qualify for the cold-boot fallback', () => {
  expect(isRestoreColdFallbackFailure(
    'guest unreachable post-restore: guest vsock /v/vsock.sock :18047 unreachable after 20s: read unix: EOF')).toBe(true);
  expect(isRestoreColdFallbackFailure('reconfigure_net: i/o timeout')).toBe(true);
  expect(isRestoreColdFallbackFailure('restoreClone IP verify: no ARP reply')).toBe(true);
  expect(isRestoreColdFallbackFailure('attach tap to bridge: exit status 1')).toBe(true);
  expect(isRestoreColdFallbackFailure(
    'clone hygiene: CRNG reseed refused, not serving a clone of a shared memory image: reseed through exec: stage agent: EOF')).toBe(true);
  expect(isRestoreColdFallbackFailure('snapshot-template x missing meta: open: no such file')).toBe(false);
  expect(isRestoreColdFallbackFailure('ch restore start: fork/exec: no such file')).toBe(false);
  expect(isRestoreColdFallbackFailure(undefined)).toBe(false);
});

test('the cold payload is the restore payload minus templateName, plus the cold-only fields', () => {
  expect(coldPayloadFromRestore({
    sandboxId: 's', templateName: 'snap', cpu: 1, ramMb: 512, envVars: { A: '1' }, egress: { v: 1 },
    coldFallback: { diskGb: 2, vsockCid: 7, templateId: 't' },
  })).toEqual({ sandboxId: 's', cpu: 1, ramMb: 512, envVars: { A: '1' }, egress: { v: 1 }, diskGb: 2, vsockCid: 7, templateId: 't' });
  expect(coldPayloadFromRestore({ sandboxId: 's', templateName: 'snap' })).toBeNull();
  expect(coldPayloadFromRestore(null)).toBeNull();
});
