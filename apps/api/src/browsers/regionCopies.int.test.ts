import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeTemplate } from '../test/factories';
import { K, __setConfigValueForTest } from '../config';
import { copyBrowserTemplatesHere } from './regionCopies';
import type { Residency, TemplateLike } from '../templateResidency';

// Fake names: a ready global row under a real browser template name would serve other int files'
// creates on this shared database.
const tag = `zz-copy-${Math.random().toString(36).slice(2, 10)}`;
const names = [`${tag}-headless`, `${tag}-headful`];
let pg: ReturnType<typeof intPg>;
const ids: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // Both current templates, ready and global; plus rows the pass must not touch.
  for (const [name, state] of [[names[0], 'ready'], [names[1], 'ready'], [`${tag}-old`, 'ready'], [names[0], 'failed']] as const) {
    const id = await makeTemplate(pg, { state });
    ids.push(id);
    await pg`UPDATE templates SET name = ${name}, manifest_s3_key = ${`m/${id}`}, region = 'eu-west' WHERE id = ${id}`;
  }
});
afterAll(async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, undefined);
  if (!pg) return;
  for (const id of ids) await pg`DELETE FROM templates WHERE id = ${id}`;
  await pg.end();
});

const absent = (tpl: TemplateLike): Residency =>
  ({ resident: false, region: 'us-east', bucket: 'b-us', state: 'absent', error: null, updatedAt: null } as unknown as Residency);

dbTest('a region asks for a copy of each current browser template it does not hold, and only those', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  const asked: string[] = [];
  const out = await copyBrowserTemplatesHere({
    names, region: 'us-east',
    residency: async (tpl) => (tpl.id === ids[1] ? ({ resident: true, bucket: 'b-us' } as Residency) : absent(tpl)),
    request: (tpl) => { asked.push(tpl.id); return 'queued'; },
  });
  expect(asked).toEqual([ids[0]]);   // the ready headless one; headful is already here
  expect(out.map((o) => o.outcome).sort()).toEqual(['queued', 'resident']);
  // Never the previous recipe (not a current name) nor a failed row of a current name.
  expect(asked).not.toContain(ids[2]);
  expect(asked).not.toContain(ids[3]);
});

dbTest('with Browsers off, or no region of its own, a pass reads nothing and asks for nothing', async () => {
  const asked: string[] = [];
  const request = (tpl: TemplateLike) => { asked.push(tpl.id); return 'queued'; };
  __setConfigValueForTest(K.BROWSERS_ENABLED, false);
  expect(await copyBrowserTemplatesHere({ names, region: 'us-east', residency: async (t) => absent(t), request })).toEqual([]);
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  expect(await copyBrowserTemplatesHere({ names, region: null, residency: async (t) => absent(t), request })).toEqual([]);
  expect(asked).toEqual([]);
});

dbTest('the real residency rule: on a single-bucket deployment every current template is already here', async () => {
  __setConfigValueForTest(K.BROWSERS_ENABLED, true);
  const asked: string[] = [];
  const out = await copyBrowserTemplatesHere({ names, region: 'eu-west', request: (tpl) => { asked.push(tpl.id); return 'queued'; } });
  expect(asked).toEqual([]);
  expect(out.every((o) => o.outcome === 'resident')).toBe(true);
});
