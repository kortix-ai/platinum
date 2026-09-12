export function resolvedTierNumber(
  name: string,
  tier: Record<string, unknown> | null | undefined,
  defaults: Record<string, Record<string, unknown>> | null | undefined,
  field: string,
): { value: number; inherited: boolean } {
  const configured = tier?.[field];
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 0) {
    return { value: configured, inherited: false };
  }
  const fallback = defaults?.[name]?.[field] ?? defaults?.free?.[field] ?? 0;
  return {
    value: typeof fallback === 'number' && Number.isSafeInteger(fallback) && fallback >= 0 ? fallback : 0,
    inherited: true,
  };
}

export function resolvedTierBoolean(
  name: string,
  tier: Record<string, unknown> | null | undefined,
  defaults: Record<string, Record<string, unknown>> | null | undefined,
  field: string,
): boolean {
  const configured = tier?.[field];
  if (typeof configured === 'boolean') return configured;
  const fallback = defaults?.[name]?.[field] ?? defaults?.free?.[field];
  return fallback === true;
}
