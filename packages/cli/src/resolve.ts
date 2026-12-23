// Name → id resolution for commands that take "a sandbox" or "a template".
// The API addresses both by id only; users think in names. An argument that
// already looks like an id is passed through untouched (no extra request).
import { CliError, type Ctx } from './context';
import { resourceIdSegment } from './util';
import { termSafe } from './output';

const SANDBOX_ID = /^sbx_[A-Za-z0-9]+$/;
const TEMPLATE_ID = /^tpl_[A-Za-z0-9]+$/;
const PAGE = 200;
const MAX_PAGES = 25;

/** The sandboxes of that name, or why the pages do not add up to one list: a sandbox made or deleted meanwhile moves the rows between them. */
async function sandboxesNamed(ctx: Ctx, want: string): Promise<any[] | string> {
  const hits: any[] = [], seen = new Set<string>();
  let total: unknown;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await ctx.client.get('/v1/sandboxes', { paginated: 'true', limit: String(PAGE), offset: String(seen.size) });
    const rows: any[] = Array.isArray(r) ? r : (r?.rows ?? []);
    // A region that did not answer may hold the sandbox meant, or a second one of that name.
    const missing: any[] = r?.regions?.unavailable ?? [];
    if (missing.length) throw new CliError(`cannot tell which sandbox is "${want}": no answer from ${missing.map((m) => termSafe(m.region)).join(', ')}`, 'use its id (sbx_…), or try again');
    if (page && r?.total !== total) return 'the list of sandboxes changed during the search';
    total = r?.total;
    for (const s of rows) {
      // One moved down, so a new one is above it: total is the same when another was deleted.
      if (seen.has(s.id)) return 'the list of sandboxes changed during the search, or two regions list the same one';
      seen.add(s.id);
      if (s.name === want || s.id === want) hits.push(s);
    }
    // An API from before has_more answers with a bare array: there a short page is the last one.
    if (!(r?.has_more ?? rows.length === PAGE)) return hits;
    // Not the end: a row that a region repeats, because its list moved between two reads, is dropped and hides the last one.
    if (!rows.length) return `the API listed ${seen.size} sandboxes and says there are more`;
  }
  throw new CliError(`cannot tell which sandbox is "${want}": only the first ${seen.size} sandboxes were searched`, 'use its id (sbx_…)');
}

/** A sandbox id, or the id of the one sandbox in this org with that name. */
export async function resolveSandboxId(ctx: Ctx, ref: unknown): Promise<string> {
  const want = String(ref ?? '').trim();
  if (!want) throw new CliError('sandbox id or name is required');
  if (SANDBOX_ID.test(want)) return want;
  let hits = await sandboxesNamed(ctx, want);
  if (typeof hits === 'string') hits = await sandboxesNamed(ctx, want);
  if (typeof hits === 'string') throw new CliError(`cannot tell which sandbox is "${want}": ${hits}`, 'use its id (sbx_…), or try again');
  if (hits.length === 1) return resourceIdSegment(hits[0].id, 'sandbox id');
  if (!hits.length) throw new CliError(`no sandbox named "${want}"`, 'see `pt sandbox list`');
  throw new CliError(`${hits.length} sandboxes are named "${want}"`, `use an id: ${hits.map((s) => s.id).join(', ')}`);
}

/** A template id, or the id of the template with that name (own org first, then shared). */
export async function resolveTemplateId(ctx: Ctx, ref: unknown): Promise<string> {
  const want = String(ref ?? '').trim();
  if (!want) throw new CliError('template id or name is required');
  if (TEMPLATE_ID.test(want)) return want;
  const r = await ctx.client.get('/v1/templates', { name: want });
  const rows: any[] = (Array.isArray(r) ? r : (r?.rows ?? [])).filter((t: any) => t?.name === want);
  const own = rows.filter((t) => (t.orgId ?? t.org_id) != null);
  const pick = own.length ? own : rows;
  if (pick.length === 1) return resourceIdSegment(pick[0].id, 'template id');
  if (!pick.length) throw new CliError(`no template named "${want}"`, 'see `pt template list`');
  throw new CliError(`${pick.length} templates are named "${want}"`, `use an id: ${pick.map((t) => t.id).join(', ')}`);
}
