/** Deployment-owned identity. Missing/invalid configuration never selects another lane. */
export type JuicefsEnvironment = 'development' | 'staging' | 'production';
export function juicefsEnvironment(env: Record<string, string | undefined> = process.env): JuicefsEnvironment | null {
  const lane = env.PT_JUICEFS_ENVIRONMENT;
  return lane === 'development' || lane === 'staging' || lane === 'production' ? lane : null;
}
export function juicefsEnvironmentEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return juicefsEnvironment(env) !== null;
}
// Disabled processes can still run cleanup/reconciliation queries. An impossible
// namespace yields no rows instead of silently operating on Development state.
export function juicefsNamespace(): string { return juicefsEnvironment() ?? 'disabled'; }
