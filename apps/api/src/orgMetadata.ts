// bauth_organization.metadata holds two writers' keys: the owner's, through the
// auth library, and the platform's (system, internal, gpuEnabled, postpaid),
// which billing and access read with authority. The library stores what an owner
// writes as a jsonb STRING of JSON, so no key in it counts: metadata->>'internal'
// is NULL there. These two writers keep it so, and keep the platform's answers.
import { eq, sql } from 'drizzle-orm';
import { bauthOrganization } from './auth/schema';
import { dbGlobal } from './db/global';
import { PLATFORM_METADATA_KEYS } from './orgErasure';

/** The owner's keys as an object. A platform key among them never counted, and in an object it would: left out. */
function ownersKeys(json: unknown): Record<string, unknown> {
  let o: unknown = json;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
  return Object.fromEntries(Object.entries(o).filter(([k]) => !(PLATFORM_METADATA_KEYS as readonly string[]).includes(k)));
}

/**
 * Store the admin's answer for one platform key of an org; the org, or null when
 * there is none. Metadata that is not an object becomes one first: `||` on a
 * jsonb string makes an array, and the answer in it is read by nobody.
 */
export async function setOrgPlatformKey(
  orgId: string, key: 'internal' | 'gpuEnabled' | 'postpaid', enabled: boolean,
): Promise<{ id: string; name: string } | null> {
  return dbGlobal.transaction(async (tx) => {
    // `kind`: drizzle decodes a jsonb string's JSON too, so the value alone cannot tell the two apart.
    const [org] = await tx.select({
      id: bauthOrganization.id, name: bauthOrganization.name, metadata: bauthOrganization.metadata,
      kind: sql<string | null>`jsonb_typeof(${bauthOrganization.metadata})`,
    }).from(bauthOrganization).where(eq(bauthOrganization.id, orgId)).for('update');
    if (!org) return null;
    const kept = org.kind === 'object' ? org.metadata : ownersKeys(org.metadata);
    await tx.update(bauthOrganization).set({ metadata: { ...kept, [key]: enabled } }).where(eq(bauthOrganization.id, orgId));
    return { id: org.id, name: org.name };
  });
}

/**
 * The drizzle handle for the auth library, whose organization update replaces
 * the whole metadata: one ordinary edit by an owner dropped the platform's keys,
 * so a postpaid customer was stopped at $0 and an org switched off was not. They
 * are carried over in the same UPDATE, so no reader ever sees the row without
 * them. An org that has none is stored as the library writes it.
 */
export function keepPlatformKeys<D extends object>(handle: D): D {
  const col = bauthOrganization.metadata;
  const keys = sql`${`{${PLATFORM_METADATA_KEYS.join(',')}}`}::text[]`;
  return new Proxy(handle, {
    get(target, prop, receiver) {
      if (prop !== 'update') return Reflect.get(target, prop, receiver);
      return (table: unknown) => {
        const update = (target as any).update(table);
        if (table !== bauthOrganization) return update;
        return { set: (values: Record<string, unknown>) => update.set(values.metadata === undefined ? values : {
          ...values,
          metadata: sql`CASE WHEN jsonb_typeof(${col}) = 'object' AND ${col} ?| ${keys}
            THEN ${JSON.stringify(ownersKeys(values.metadata))}::jsonb
              || (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(${col}) e WHERE e.key = ANY(${keys}))
            ELSE ${JSON.stringify(values.metadata)}::jsonb END`,
        }) };
      };
    },
  });
}
