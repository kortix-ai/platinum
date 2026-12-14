// The 16 public volume operations in the spec, made from the same table the
// requests are served by (volumeOperations.ts) and the entries of the routes
// they stand for: the spec cannot name a view or an action that is not served,
// and a route's documented fields and statuses are written once.
import { LEGACY_VOLUME_OPERATIONS, VOLUME_SELECTORS, queryPathParams, type Selector } from '../volumeOperations';

type JSON = Record<string, unknown>;
type Maps = {
  bodies: Record<string, JSON>;
  responses: Record<string, Record<string, JSON>>;
  query: Record<string, JSON[]>;
};

const distinct = (xs: JSON[]): JSON[] => {
  const seen = new Set<string>();
  // Two references to one schema are one, whatever each route's description adds.
  return xs.filter((x) => { const k = String(x.$ref ?? JSON.stringify(x)); return !seen.has(k) && !!seen.add(k); });
};
const oneOf = (xs: JSON[]): JSON => { const d = distinct(xs); return d.length === 1 ? d[0]! : { oneOf: d }; };

function selectorParam(sel: Selector): JSON {
  const lines = Object.entries(sel.choices).map(([k, c]) => `\`${k}\`${k === sel.default ? ' (default)' : ''}: ${c.summary}.`);
  return {
    name: sel.param, in: 'query', required: sel.default === null,
    schema: { type: 'string', enum: Object.keys(sel.choices), ...(sel.default ? { default: sel.default } : {}) },
    description: `${sel.param === 'view' ? 'What to read' : 'What to do'}. ${lines.join(' ')}`,
  };
}

/** What the registry does not describe: a route that was never in the SDK spec. */
const CONFLICTS: Record<string, JSON> = { 200: {
  type: 'object',
  properties: {
    conflicts: { type: 'array', items: { type: 'object', properties: {
      path: { type: 'string', description: 'The conflict copy.' }, commit_id: { type: 'string' }, sandbox_id: { type: ['string', 'null'] },
      mount_id: { type: ['string', 'null'] }, created_at: { type: 'string', format: 'date-time' },
    }, required: ['path', 'commit_id', 'created_at'] } },
    next_cursor: { type: ['string', 'null'], description: 'Pass as after to read on.' }, more: { type: 'boolean' },
  }, required: ['conflicts', 'more'],
} };
const CONFLICTS_QUERY: JSON[] = [{ name: 'limit', in: 'query', required: false, schema: { type: 'integer' } }, { name: 'after', in: 'query', required: false, schema: { type: 'string' } }];

export type VolumeOperationSpec = { query: JSON[]; body: JSON | null; responses: Record<string, JSON> };

/**
 * The spec of each operation with a view or an action, from the registry's
 * entries of the routes it stands for. For the public reference only: the SDK
 * spec (scripts/emit-openapi.ts) keeps each route's own entry, so a published
 * SDK's types do not move.
 */
export function volumeOperationSpecs(m: Maps): Record<string, VolumeOperationSpec> {
  return Object.fromEntries(Object.entries(VOLUME_SELECTORS).map(([op, sel]) => {
    const choices = Object.entries(sel.choices);
    const tag = (k: string) => `${sel.param}=${k}`;
    // Query parameters: those of every choice, each saying which take it.
    const params = new Map<string, { param: JSON; of: string[]; must: boolean }>();
    for (const [k, c] of choices) {
      const own = [...queryPathParams(op, c.serves).map((name): JSON => ({ name, in: 'query', required: true, schema: { type: 'string' } })), ...(c.serves.endsWith('/conflicts') ? CONFLICTS_QUERY : m.query[c.serves] ?? [])];
      for (const p of own) {
        const name = String(p.name);
        const had = params.get(name);
        if (had) { had.of.push(k); had.must &&= !!p.required; } else params.set(name, { param: p, of: [k], must: !!p.required });
      }
    }
    const query = [selectorParam(sel), ...[...params.values()].map(({ param, of, must }) => {
      const some = of.length < choices.length;
      const where = some ? `Only with ${of.map(tag).join(', ')}${must ? ', which needs it' : ''}.` : '';
      const description = [where, param.description].filter(Boolean).join(' ');
      return { ...param, required: must && !some, ...(description ? { description } : {}) };
    })];
    const bodies = choices.map(([, c]) => m.bodies[c.serves]).filter((b): b is JSON => !!b);
    const statuses = new Map<string, JSON[]>();
    for (const [k, c] of choices) {
      const r = m.responses[c.serves] ?? (c.serves.endsWith('/conflicts') ? CONFLICTS : null) ?? { 200: { type: 'object', description: `The answer of ${tag(k)}.` } };
      for (const [status, schema] of Object.entries(r)) statuses.set(status, [...(statuses.get(status) ?? []), schema]);
    }
    return [op, { query, body: bodies.length ? oneOf(bodies) : null, responses: Object.fromEntries([...statuses].sort().map(([s, xs]) => [s, oneOf(xs)])) }];
  }));
}

/** An earlier route the public reference leaves out; it still answers. */
export const isLegacyVolumeOperation = (op: string): boolean => LEGACY_VOLUME_OPERATIONS.has(op);
