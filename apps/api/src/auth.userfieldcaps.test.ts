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
      const ok = await hooks.create.before({ ...base, name: 'n'.repeat(C.name), image: '/v1/auth/users/user_cap/avatar?v=1' }, { path });
      expect(ok.data.name.length).toBe(C.name);
      expect(ok.data.image).toBe('/v1/auth/users/user_cap/avatar?v=1');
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

// A typed image is our own avatar URL or nothing: any other URL is fetched by
// every member's browser that shows the roster (a tracking pixel). Review
// 2026-11-16: /sign-up/email and /update-user took any https URL.
describe('a typed image that is not our own avatar URL', () => {
  const REMOTE = ['https://evil.example/p.gif', 'http://10.0.0.1/x.png', '//evil.example/p.gif', 'javascript:alert(1)',
    '/v1/auth/users/u1/avatar?v=1&x=https://evil', '/v1/auth/users/../../evil/avatar'];
  test('is a 400 on sign-up, /update-user and the admin routes', async () => {
    for (const image of REMOTE) {
      for (const path of ['/sign-up/email', '/admin/create-user']) {
        expect({ image, path, s: await status(hooks.create.before({ ...base, name: 'n', image }, { path })) }).toEqual({ image, path, s: 400 });
      }
      for (const path of ['/update-user', '/admin/update-user']) {
        expect({ image, path, s: await status(hooks.update.before({ image }, { path })) }).toEqual({ image, path, s: 400 });
      }
    }
  });
  test('our own avatar URL, null and empty pass', async () => {
    for (const image of ['/v1/auth/users/user_01ABC/avatar?v=1789000000000', '/v1/auth/users/u-1/avatar', null, '']) {
      expect(await status(hooks.update.before({ image }, { path: '/update-user' }))).toBe('ok');
    }
  });
  test('an OAuth provider\'s avatar is kept', async () => {
    const g = 'https://lh3.googleusercontent.com/a/ACg8ocK-example=s96-c';
    expect((await hooks.create.before({ ...base, name: 'n', image: g }, { path: '/callback/:id' })).data.image).toBe(g);
    expect(await hooks.update.before({ image: g }, { path: '/callback/:id' })).toBeUndefined();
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
