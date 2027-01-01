/**
 * A query-string integer, for routes outside billing.ts (whose finiteInt this
 * mirrors, same semantics).
 *
 * Hand-rolled `parseInt(c.req.query('limit'))` turned `?limit=abc` into NaN,
 * and Math.min/Math.max carry NaN through: drizzle then emits NO LIMIT/OFFSET
 * clause (the whole table) and a raw `LIMIT ${n}` sends 'NaN' to Postgres (500).
 *
 * Garbage or absent falls back; out-of-range CLAMPS (a caller asking for more
 * than we allow wants as much as we allow, not an error).
 */
export function finiteInt(
  raw: string | undefined | null,
  o: { min: number; max: number; fallback?: number },
): number | undefined {
  if (raw == null || raw.trim() === '') return o.fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return o.fallback;
  const i = Math.trunc(n);
  if (i < o.min) return o.min;
  if (i > o.max) return o.max;
  return i;
}
