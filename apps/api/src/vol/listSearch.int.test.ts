// The dashboard loads the newest volumes and finds the rest through `q`: a
// volume past the loaded pages must be findable, or it is silently hidden.
import { afterAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';

const pg = intPg();
let org = '';
afterAll(async () => {
  if (DB_READY && org) {
    await pg`DELETE FROM volumes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

dbTest('q finds a volume past the first pages by part of its name or the start of its id, and pages', async () => {
  const { listVolumes } = await import('./service');
  org = await makeOrg(pg);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           SELECT 'vol_' || lpad(upper(to_hex(g)), 26, '0'), ${org}, 'data-' || g, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1
             FROM generate_series(1, 250) g`;
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           VALUES ('vol_00000000000000000000000000', ${org}, 'Old_Archive', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;

  // The oldest id is on the last page of the full list.
  const first = await listVolumes(org, { limit: 100, includeTemporary: false });
  expect(first.volumes.map((v: any) => v.name)).not.toContain('Old_Archive');
  expect(first.next_cursor).not.toBeNull();

  const byName = await listVolumes(org, { limit: 100, includeTemporary: false, q: 'old_arch' });
  expect(byName.volumes.map((v: any) => v.name)).toEqual(['Old_Archive']);
  const byId = await listVolumes(org, { limit: 100, includeTemporary: false, q: 'vol_00000000000000000000000000' });
  expect(byId.volumes.map((v: any) => v.name)).toContain('Old_Archive');
  // LIKE wildcards in q are literal: '_' does not match any character.
  expect((await listVolumes(org, { limit: 100, includeTemporary: false, q: 'data_1' })).volumes).toHaveLength(0);

  // A search pages like the list.
  const p1 = await listVolumes(org, { limit: 50, includeTemporary: false, q: 'data-' });
  const p2 = await listVolumes(org, { limit: 200, includeTemporary: false, q: 'data-', before: p1.next_cursor });
  expect(p1.volumes.length + p2.volumes.length).toBe(250);
  expect(p2.next_cursor).toBeNull();
});

dbTest('mount_summary counts sandboxes, read-only mounts and their creators, most sandboxes first', async () => {
  const { listVolumes } = await import('./service');
  const o = await makeOrg(pg);
  const tpl = await makeTemplate(pg);
  const t = Date.now().toString(36);
  const ana = `usr_ms_a_${t}`, ben = `usr_ms_b_${t}`, gone = `usr_ms_g_${t}`;
  for (const [id, name] of [[ana, 'Ana Lima'], [ben, 'Ben Ode'], [gone, 'Gone Person']]) {
    await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at) VALUES (${id}, ${name}, ${id + '@example.test'}, true, now(), now())`;
  }
  for (const id of [ana, ben]) await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES (${'mem_' + id}, ${o}, ${id}, 'member', now())`;
  const vol = 'vol_' + ('MS' + t.toUpperCase()).padStart(26, '0');
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           VALUES (${vol}, ${o}, 'shared-data', 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;
  // ana: 3 sandboxes (the first also mounts it read-only), ben: 1, a departed user: 1, a system sandbox: 1.
  const sbxs: string[] = [];
  let i = 0;
  for (const by of [ana, ana, ana, ben, gone, null]) {
    const sbx = await makeSandbox(pg, { orgId: o, templateId: tpl }, { createdBy: by });
    sbxs.push(sbx);
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, read_only) VALUES (${`vm_ms_${t}_${i++}`}, ${vol}, ${o}, ${sbx}, '/data', 'mounted', false)`;
  }
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state, read_only) VALUES (${`vm_ms_${t}_ro`}, ${vol}, ${o}, ${sbxs[0]}, '/ro', 'mounted', true)`;
  try {
    const [v] = (await listVolumes(o, { limit: 10, includeTemporary: false })).volumes as any[];
    expect(v.live_mounts).toBe(7);
    expect(v.mount_summary).toMatchObject({ sandboxes: 6, read_only: 1, user_count: 3 });
    expect(v.mount_summary.users[0]).toMatchObject({ id: ana, name: 'Ana Lima', sandboxes: 3 });
    // Someone who left the organization keeps the count, not the name.
    expect(v.mount_summary.users.find((u: any) => u.id === gone)).toMatchObject({ name: null, email: null, image: null, sandboxes: 1 });
  } finally {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${vol}`;
    await pg`DELETE FROM volumes WHERE id = ${vol}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxs)}`;
    await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxs)}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
    await pg`DELETE FROM bauth_member WHERE organization_id = ${o}`;
    await cleanupOrg(pg, o);
    await pg`DELETE FROM bauth_user WHERE id IN ${pg([ana, ben, gone])}`;
  }
});
