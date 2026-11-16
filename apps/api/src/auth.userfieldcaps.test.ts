// Name and image caps on bauth_user (auth/index.ts USER_FIELD_CAPS), wired into
// better-auth's user create/update database hooks, and the personal org name
// the sign-up makes from the user's name.
//
// better-auth bounds neither field: a sign-up stored a name or image of any size
// up to the 1 MiB /api/auth body cap, and both ride in the session cookie cache,
// /me, every roster and invite email. The personal-org insert skipped the org
// name cap too.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

const inserted: { table: string; values: any }[] = [];
mock.module('./db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
    insert: (t: Table) => ({ values: async (values: any) => { inserted.push({ table: getTableName(t), values }); return []; } }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));

const { auth, USER_FIELD_CAPS: C, ORG_FIELD_CAPS } = await import('./auth/index');
const hooks = (auth.options as any).databaseHooks.user;
beforeEach(() => { inserted.length = 0; });

async function status(p: Promise<unknown>): Promise<number | 'ok'> {
  try { await p; return 'ok'; } catch (e: any) { return e?.statusCode ?? e?.status ?? -1; }
}
const base = { id: 'user_cap', email: 'cap@example.com', emailVerified: false };

describe('a name or image the caller typed', () => {
  for (const path of ['/sign-up/email', '/admin/create-user']) {
    test(`${path}: over the cap is a 400, at the cap passes`, async () => {
      expect(await status(hooks.create.before({ ...base, name: 'n'.repeat(C.name + 1) }, { path }))).toBe(400);
      expect(await status(hooks.create.before({ ...base, name: 'n', image: 'https://i.example/' + 'x'.repeat(C.image) }, { path }))).toBe(400);
      const ok = await hooks.create.before({ ...base, name: 'n'.repeat(C.name), image: 'h'.repeat(C.image) }, { path });
      expect(ok.data.name.length).toBe(C.name);
      expect(ok.data.image.length).toBe(C.image);
    });
  }

  test('the founder bootstrap is capped too', async () => {
    process.env.PT_ADMIN_EMAILS = base.email;
    try {
      expect(await status(hooks.create.before({ ...base, name: 'n'.repeat(5000) }, { path: '/sign-up/email' }))).toBe(400);
    } finally { delete process.env.PT_ADMIN_EMAILS; }
  });

  test('/update-user and admin update-user: over the cap is a 400; a partial update passes untouched', async () => {
    for (const path of ['/update-user', '/admin/update-user']) {
      expect(await status(hooks.update.before({ name: 'n'.repeat(C.name + 1) }, { path }))).toBe(400);
      expect(await status(hooks.update.before({ image: 'x'.repeat(C.image + 1) }, { path }))).toBe(400);
    }
    expect(await hooks.update.before({ name: 'Ada Lovelace', image: null }, { path: '/update-user' })).toBeUndefined();
    expect(await hooks.update.before({ emailVerified: true, updatedAt: new Date() }, null)).toBeUndefined();
  });
});

describe('a name or image the OAuth provider supplied', () => {
  test('is clipped (name) or dropped (image), never refused', async () => {
    const long = 'Ä'.repeat(C.name - 1) + '😀';  // the cap falls inside the surrogate pair
    const r = await hooks.create.before({ ...base, name: long, image: 'https://avatars.example/' + 'x'.repeat(C.image) }, { path: '/callback/:id' });
    expect(r.data.name).toBe('Ä'.repeat(C.name - 1));
    expect(r.data.image).toBeNull();
    const u = await hooks.update.before({ name: 'n'.repeat(500) }, { path: '/callback/:id' });
    expect(u.data.name.length).toBe(C.name);
    const id = await hooks.create.before({ ...base, name: 'n'.repeat(500) }, { path: '/sign-in/social' });
    expect(id.data.name.length).toBe(C.name);
  });
});

test('the personal org name is clipped to the org name cap', async () => {
  await hooks.create.after({ ...base, name: 'n'.repeat(C.name) }, null);
  const org = inserted.find((i) => i.table === 'bauth_organization');
  expect(org).toBeDefined();
  expect(org!.values.name.length).toBe(ORG_FIELD_CAPS.name);
  expect(org!.values.name.startsWith('nnnn')).toBe(true);
  await hooks.create.after({ ...base, id: 'user_short', name: 'Ada' }, null);
  expect(inserted.filter((i) => i.table === 'bauth_organization')[1].values.name).toBe("Ada's Workspace");
});
