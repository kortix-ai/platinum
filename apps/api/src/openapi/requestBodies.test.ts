// The published request bodies (REQUEST_BODIES, served as /openapi.json and rendered as platinum.dev/docs/api) must
// name the fields the handlers actually read. On 2026-11-16 they did not:
//   - POST /v1/sandboxes listed `type` (persistent/ephemeral), which CreateBody does not have, so the server drops it
//     (docs/sandboxes.md says so), and left out parent_id, network and allow_internet_access, which the docs teach;
//   - PATCH /v1/volumes/{v} required `name` and listed nothing else, while the handler takes any of name, sync_mode
//     and durability (docs/volumes.md switches durability with {"durability":"fsync"});
//   - POST /v1/sandboxes/{id}/network had no body schema at all;
//   - POST /v1/volumes and PUT /v1/volumes/{v} left out sync_mode, which both read.
// The handlers' schemas are read from source so this test needs no database and no server boot.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REQUEST_BODIES } from './registry';
import { parseFsType } from '../vol/sharedfs';

const src = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const published = (op: string) => {
  const body = REQUEST_BODIES[op] as { properties?: Record<string, unknown>; required?: string[] } | undefined;
  expect(body, `${op} has a published request body`).toBeTruthy();
  return { fields: Object.keys(body!.properties ?? {}).sort(), required: body!.required ?? [] };
};
/** The top-level keys of the `z.object({ ... })` that starts at `marker` in `text` (two-space indented members). */
function zodKeys(text: string, marker: string, indent = '  '): string[] {
  const start = text.indexOf(marker);
  expect(start, `found ${marker}`).toBeGreaterThan(-1);
  const end = text.indexOf(`\n${indent.slice(2)}})`, start);
  const block = text.slice(start + marker.length, end);
  return [...block.matchAll(new RegExp(`^${indent}([A-Za-z_]+):`, 'gm'))].map((m) => m[1]);
}
const snake = (k: string) => !/[A-Z]/.test(k);

// Accepted by CreateBody and deliberately left out of the public reference.
const UNPUBLISHED_CREATE: Record<string, string> = {
  worker: 'Platinum Workers cells, behind a per-org flag',
  volume_ids: 'legacy array form of volumes',
  profile: 'agent profiles, behind flags.agent_profiles',
  root_volume: 'PTXP root disks, not a public feature',
  runtime: 'only microvm is implemented',
  wait: 'legacy spelling of ?wait_for_state=running',
  exposed_ports: 'z.never(): a 400 that names expose',
  ports: 'z.never(): a 400 that names expose',
};

test('POST /v1/sandboxes publishes every field CreateBody takes, and none it drops', () => {
  const accepted = zodKeys(src('api/sandboxes.ts'), 'const CreateBody = z.object({').filter(snake);
  expect(accepted).toContain('parent_id');
  const { fields } = published('POST /v1/sandboxes');
  const missing = accepted.filter((k) => !fields.includes(k) && !(k in UNPUBLISHED_CREATE));
  const ignored = fields.filter((k) => !accepted.includes(k));
  expect({ missing, ignored }).toEqual({ missing: [], ignored: [] });
});

test('PATCH /v1/volumes/{v} publishes name, sync_mode, durability, retention and s3_config, none required', () => {
  const volumes = src('api/volumes.ts');
  const at = volumes.indexOf(".patch('/:v',");
  expect(at, 'found the PATCH /v1/volumes/:v handler').toBeGreaterThan(-1);
  const handler = volumes.slice(at, volumes.indexOf('\n  }))', at));
  const read = [...new Set([...handler.matchAll(/body\.(\w+) [!=]== undefined|body\.(s3_config)/g)].map((m) => m[1] ?? m[2]))];
  expect(read.sort()).toEqual(['durability', 'name', 'retention', 's3_config', 'sync_mode']);
  const { fields, required } = published('PATCH /v1/volumes/{v}');
  expect(fields).toEqual(['durability', 'name', 'retention', 's3_config', 'sync_mode']);
  expect(required).toEqual([]);
});

test('POST and PUT /v1/volumes publish sync_mode (deprecated, accepted and ignored) and retention', () => {
  const volumes = src('api/volumes.ts');
  expect(volumes).not.toContain('parseSyncMode');
  // PUT reads it only to ask for a block volume when it names "git".
  expect(volumes).toContain("body.sync_mode ?? c.req.query('sync_mode')");
  // Naming a mode also asks POST for a block volume.
  expect(src('vol/sharedfs.ts')).toContain('body?.sync_mode');
  expect(volumes.match(/parseRetention\(body\.retention\)/g)?.length).toBe(2);
  expect(published('POST /v1/volumes').fields).toEqual(['if_exists', 'name', 'region', 'retention', 'source', 'sync_mode', 'temporary', 'type']);
  expect(volumes).toContain("early.if_exists === 'open'");
  expect(published('PUT /v1/volumes/{v}').fields).toEqual(['retention', 'sync_mode']);
});

test('volumes called Drive and Disk keep every value clients send and read', () => {
  expect(parseFsType({})).toBe('sharedfs');
  expect(parseFsType({ type: 'sharedfs' })).toBe('sharedfs');
  expect(parseFsType({ type: 'block' })).toBe('block');
  for (const sync_mode of ['git', 'drive']) {
    expect(parseFsType({ sync_mode })).toBe('block');
    expect(parseFsType({ type: 'block', sync_mode })).toBe('block');
  }
  expect(parseFsType({ type: 'Drive' })).toHaveProperty('problem');
  const spec = JSON.parse(readFileSync(join(import.meta.dir, '../../openapi.codegen.json'), 'utf8'));
  const body = (op: string) => spec.paths[op].post.requestBody.content['application/json'].schema.properties;
  expect(body('/v1/volumes').type.enum).toEqual(['sharedfs', 'block']);
  expect(spec.components.schemas.Volume.properties.type.enum).toEqual(['sharedfs', 'block']);
  expect([...body('/v1/volumes/{v}/convert').to.enum].sort()).toEqual(['block', 'shared']);
});

test('POST /v1/sandboxes/{id}/network and the create network field publish what NetworkInputZ takes', () => {
  const network = src('api/network.ts');
  const policy = zodKeys(network, '  network: z.object({', '    ').filter(snake);
  expect(policy).toContain('allow_out');
  // No `export` in the marker: #3395 un-exported NetworkInputZ, and the keys are what matter, not the visibility.
  const top = zodKeys(network, 'const NetworkInputZ = z.object({').filter(snake);
  expect(top).toEqual(['allow_internet_access', 'network']);

  const update = published('POST /v1/sandboxes/{id}/network').fields;
  expect(update).toEqual([...new Set([...policy, 'allow_internet_access'])].sort());

  const create = REQUEST_BODIES['POST /v1/sandboxes'] as { properties: Record<string, { properties?: object }> };
  expect(Object.keys(create.properties.network.properties ?? {}).sort()).toEqual(policy.filter((k) => k !== 'allow_internet_access').sort());
  expect(create.properties.allow_internet_access).toBeTruthy();
});

test('POST /v1/volumes/{v}/redactions publishes the fields parseRedactBody reads, commits and reason required', () => {
  const parser = src('vol/redact.ts');
  const at = parser.indexOf('export function parseRedactBody(');
  expect(at, 'found parseRedactBody').toBeGreaterThan(-1);
  const read = [...new Set([...parser.slice(at).matchAll(/body\.(\w+)/g)].map((m) => m[1]!))].sort();
  expect(read).toEqual(['commits', 'confirm_data_loss', 'dry_run', 'reason']);
  const { fields, required } = published('POST /v1/volumes/{v}/redactions');
  expect(fields).toEqual(read);
  expect(required.sort()).toEqual(['commits', 'reason']);
});

test('an app\'s create and change publish every field they take, and none they drop', () => {
  const apps = src('api/apps.ts');
  for (const [op, marker, required] of [['POST /v1/apps', 'const CreateBody = z.object({', ['slug']], ['PATCH /v1/apps/{id}', 'const PatchBody = z.object({', []]] as const) {
    // Those that take null alone so far ask for nothing: NoProjectYetZ and the like.
    const notYet = new Set([...apps.matchAll(/^  (\w+): No\w+YetZ,/gm)].map((m) => m[1]!));
    const accepted = zodKeys(apps, marker).filter((k) => !notYet.has(k));
    expect(accepted).toEqual(expect.arrayContaining(['start_cmd', 'health_cmd', 'ports', 'watch_paths']));
    expect({ op, ...published(op) }).toEqual({ op, fields: accepted.sort(), required: [...required] });
  }
});

test('an app\'s deploy and rollback publish what they take', () => {
  const apps = src('api/apps.ts'), taken = (route: string) => {
    const at = apps.indexOf(`.post('${route}'`);
    return [...apps.slice(at, apps.indexOf('.parse(', at)).matchAll(/(\w+): (?:SourceZ|z\.)/g)].map((m) => m[1]!).sort();
  };
  expect(published('POST /v1/apps/{id}/deploy')).toEqual({ fields: taken('/:id/deploy'), required: [] });
  expect(published('POST /v1/apps/{id}/rollback')).toEqual({ fields: taken('/:id/rollback'), required: [] });
  expect(taken('/:id/rollback')).toEqual(['to_deployment_id', 'to_release']);
  const template = [...apps.slice(apps.indexOf('const TemplateDeployBody'), apps.indexOf('const PatchBody')).matchAll(/^  (\w+): /gm)].map((m) => m[1]!);
  expect(template).toContain('env');
  expect(published('POST /v1/apps/templates/{id}/deploy')).toEqual({ fields: template.sort(), required: ['slug'] });
});
