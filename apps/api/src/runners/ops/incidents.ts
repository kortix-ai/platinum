// Incidents about the Runners service: opened, updated and resolved by an
// operator (/internal/admin/runners/incidents), read by every org
// (GET /v1/runners/status). An incident is about the shared service, not a
// tenant, so it has no org.

import { sql } from '../../db/client';
import { COMPONENTS, type ComponentKey } from './status';

export const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved'] as const;
export const IMPACTS = ['none', 'minor', 'major', 'critical'] as const;
export type IncidentStatus = (typeof STATUSES)[number];
export type Impact = (typeof IMPACTS)[number];

export type Incident = {
  id: number; title: string; status: IncidentStatus; impact: Impact; components: ComponentKey[];
  startedAt: number; resolvedAt: number | null; updatedAt: number;
  updates: Array<{ id: number; t: number; status: IncidentStatus; body: string }>;
};

export class InvalidInput extends Error {}

function parseComponents(v: unknown): ComponentKey[] {
  if (v === undefined) return [];
  // Read here, not at load: status.ts and this file import each other.
  const componentKeys = new Set<string>(COMPONENTS.map(c => c.key));
  if (!Array.isArray(v) || v.some(c => typeof c !== 'string' || !componentKeys.has(c))) {
    throw new InvalidInput(`components: a list of ${[...componentKeys].join(', ')}`);
  }
  return [...new Set(v)] as ComponentKey[];
}
const pick = <T extends string>(v: unknown, allowed: readonly T[], what: string, d?: T): T => {
  if (v === undefined && d !== undefined) return d;
  if (typeof v !== 'string' || !allowed.includes(v as T)) throw new InvalidInput(`${what}: one of ${allowed.join(', ')}`);
  return v as T;
};
const text = (v: unknown, what: string, max: number, required = true): string => {
  if (v === undefined && !required) return '';
  if (typeof v !== 'string' || (required && !v.trim())) throw new InvalidInput(`${what} is required`);
  if (v.length > max) throw new InvalidInput(`${what}: at most ${max} characters`);
  return v.trim();
};

type Row = { id: string; title: string; status: IncidentStatus; impact: Impact; components: ComponentKey[]; started_at: string; resolved_at: string | null; updated_at: string };
const n = (v: string | number | null) => (v == null ? null : Number(v));

async function withUpdates(rows: readonly Row[]): Promise<Incident[]> {
  if (!rows.length) return [];
  const ups = await sql<Array<{ id: string; incident_id: string; t: string; status: IncidentStatus; body: string }>>`
    SELECT id, incident_id, t, status, body FROM runner_incident_updates WHERE incident_id = ANY(${rows.map(r => r.id)}::bigint[]) ORDER BY t DESC, id DESC`;
  return rows.map(r => ({
    id: Number(r.id), title: r.title, status: r.status, impact: r.impact, components: r.components,
    startedAt: Number(r.started_at), resolvedAt: n(r.resolved_at), updatedAt: Number(r.updated_at),
    updates: ups.filter(u => u.incident_id === r.id).map(u => ({ id: Number(u.id), t: Number(u.t), status: u.status, body: u.body })),
  }));
}

/** Open incidents, and those resolved within `days` (the status shows both). */
export async function recentIncidents(days = 14, now = Date.now()): Promise<Incident[]> {
  return withUpdates(await sql<Row[]>`
    SELECT * FROM runner_incidents WHERE resolved_at IS NULL OR resolved_at >= ${now - days * 86_400_000}
    ORDER BY resolved_at IS NULL DESC, started_at DESC LIMIT 50`);
}

export async function allIncidents(limit = 100): Promise<Incident[]> {
  return withUpdates(await sql<Row[]>`SELECT * FROM runner_incidents ORDER BY started_at DESC LIMIT ${limit}`);
}

export async function getIncident(id: number): Promise<Incident | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return (await withUpdates(await sql<Row[]>`SELECT * FROM runner_incidents WHERE id = ${id}`))[0] ?? null;
}

/** Open one: title, impact, affected components and the first update's text. */
export async function openIncident(input: Record<string, unknown>, author: string | null, now = Date.now()): Promise<Incident> {
  const title = text(input.title, 'title', 200);
  const body = text(input.body, 'body', 5000);
  const impact = pick(input.impact, IMPACTS, 'impact', 'minor');
  const status = pick(input.status, STATUSES.filter(s => s !== 'resolved'), 'status', 'investigating');
  const components = parseComponents(input.components);
  const id = await sql.begin(async (tx: any) => {
    const [r] = await tx`
      INSERT INTO runner_incidents (title, status, impact, components, created_by, started_at, updated_at)
      VALUES (${title}, ${status}, ${impact}, ${JSON.stringify(components)}::jsonb, ${author}, ${now}, ${now}) RETURNING id`;
    await tx`INSERT INTO runner_incident_updates (incident_id, t, status, body, author) VALUES (${r.id}, ${now}, ${status}, ${body}, ${author})`;
    return Number(r.id);
  });
  return (await getIncident(id as number))!;
}

/**
 * Post an update: a note (`body`), optionally moving the status (resolving
 * stamps resolved_at; reopening clears it) or changing the title, impact or
 * components. Null if there is no such incident.
 */
export async function updateIncident(id: number, input: Record<string, unknown>, author: string | null, now = Date.now()): Promise<Incident | null> {
  const cur = await getIncident(id);
  if (!cur) return null;
  const status = pick(input.status, STATUSES, 'status', cur.status);
  const body = text(input.body, 'body', 5000, false) || (status !== cur.status ? `Status: ${status}.` : '');
  if (!body && input.title === undefined && input.impact === undefined && input.components === undefined) {
    throw new InvalidInput('nothing to update: send body, status, title, impact or components');
  }
  const title = input.title === undefined ? cur.title : text(input.title, 'title', 200);
  const impact = pick(input.impact, IMPACTS, 'impact', cur.impact);
  const components = input.components === undefined ? cur.components : parseComponents(input.components);
  const resolvedAt = status === 'resolved' ? (cur.resolvedAt ?? now) : null;
  await sql.begin(async (tx: any) => {
    await tx`UPDATE runner_incidents SET title = ${title}, status = ${status}, impact = ${impact}, components = ${JSON.stringify(components)}::jsonb,
             resolved_at = ${resolvedAt}, updated_at = ${now} WHERE id = ${id}`;
    if (body) await tx`INSERT INTO runner_incident_updates (incident_id, t, status, body, author) VALUES (${id}, ${now}, ${status}, ${body}, ${author})`;
  });
  return getIncident(id);
}
