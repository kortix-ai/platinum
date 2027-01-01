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

test('a restore whose snapshot template was dropped under it falls back to a cold boot, and only that', () => {
  const dir = '/var/platinum/data/snapshot-templates/stateful-tpl_01KZQFF8GS';
  // Exactly what host-agent restoreClone / restoreCloneFrom / cloneForkRootfs return
  // (snapshot_keep_page_cache_test.go TestRestoreCloneOfAMissingTemplateFailsBeforeAJail).
  for (const msg of [
    `snapshot-template stateful-tpl_01KZQFF8GS missing meta: open ${dir}/meta.json: no such file or directory`,
    `snapshot-template stateful-tpl_01KZQFF8GS missing config.json: stat ${dir}/config.json: no such file or directory`,
    `snapshot-template stateful-tpl_01KZQFF8GS missing state.json: stat ${dir}/state.json: no such file or directory`,
    `snapshot-template stateful-tpl_01KZQFF8GS missing memory-ranges: stat ${dir}/memory-ranges: no such file or directory`,
    `snapshot-template stateful-tpl_01KZQFF8GS missing rootfs-template.ext4: stat ${dir}/rootfs-template.ext4: no such file or directory`,
    `read snap config: open ${dir}/config.json: no such file or directory`,
    `fork reflink rootfs: reflink unavailable for ${dir}/rootfs-template.ext4 (exit status 1: cp: cannot stat '${dir}/rootfs-template.ext4': No such file or directory) — refusing a full byte copy of a snapshot rootfs, which moves more bytes than the cold boot this fork was chosen over; the data root must be on a reflink-capable filesystem (XFS reflink=1)`,
    `fork reflink rootfs: reflink unavailable for ${dir}/rootfs-template.ext4 (exit status 1: cp: cannot stat ‘${dir}/rootfs-template.ext4’: No such file or directory) — refusing a full byte copy`,
  ]) expect(isRestoreColdFallbackFailure(msg)).toBe(true);
  for (const msg of [
    // Not gone: unreadable, corrupt, or a data root that cannot reflink (deterministic).
    `snapshot-template stateful-tpl_01KZQFF8GS missing meta: open ${dir}/meta.json: permission denied`,
    'snap meta: unexpected end of JSON input',
    `fork reflink rootfs: reflink unavailable for ${dir}/rootfs-template.ext4 (exit status 1: cp: failed to clone '/var/platinum/data/vms/sbx_1/rootfs.ext4' from '${dir}/rootfs-template.ext4': Operation not supported) — refusing a full byte copy`,
    // A stop snapshot's clone (memclone.go), not a template.
    'read snap config: open /var/platinum/data/vms/sbx_1/stop-snap/config.json: no such file or directory',
    // The same words inside some other failure.
    `ch restore start: snapshot-template x missing meta: open ${dir}/meta.json: no such file or directory`,
    'snapshot-template x missing memory-ranges: stat /tmp/x/memory-ranges: no such file or directory',
  ]) expect(isRestoreColdFallbackFailure(msg)).toBe(false);
});

test('the cold payload is the restore payload minus templateName, plus the cold-only fields', () => {
  expect(coldPayloadFromRestore({
    sandboxId: 's', templateName: 'snap', cpu: 1, ramMb: 512, envVars: { A: '1' }, egress: { v: 1 },
    coldFallback: { diskGb: 2, vsockCid: 7, templateId: 't' },
  })).toEqual({ sandboxId: 's', cpu: 1, ramMb: 512, envVars: { A: '1' }, egress: { v: 1 }, diskGb: 2, vsockCid: 7, templateId: 't' });
  expect(coldPayloadFromRestore({ sandboxId: 's', templateName: 'snap' })).toBeNull();
  expect(coldPayloadFromRestore(null)).toBeNull();
});
