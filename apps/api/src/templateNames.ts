// Template NAME by id, for the per-sandbox GET.
//
// The single-sandbox GET ran one SELECT on templates per call just to add
// `templateName` to the response. api/sandboxes.ts already caches the whole
// template ROW for the create path (tplCache), but that cache is keyed by the
// caller's lookup key and org, and the serializer only has the id. A rename
// shows up here within TTL_MS — the same staleness the create path accepts for
// the entire row, and a rename is an operator action measured in days apart.
import { db } from './db/client';
import { templates } from './db/schema';
import { eq } from 'drizzle-orm';

export const TEMPLATE_NAME_TTL_MS = 5_000;
const cache = new Map<string, { name: string | null; expires: number }>();

export async function templateNameById(id: string): Promise<string | null> {
  const now = Date.now();
  const hit = cache.get(id);
  if (hit && hit.expires > now) return hit.name;
  const [t] = await db.select({ name: templates.name }).from(templates).where(eq(templates.id, id)).limit(1);
  const name = t?.name ?? null;
  cache.set(id, { name, expires: now + TEMPLATE_NAME_TTL_MS });
  if (cache.size > 10_000) {
    for (const [k, v] of cache) { if (v.expires < now) cache.delete(k); if (cache.size < 5_000) break; }
  }
  return name;
}

export function invalidateTemplateName(id: string): void { cache.delete(id); }
export function __resetTemplateNameCacheForTests(): void { cache.clear(); }
