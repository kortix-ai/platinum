import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunReceipt {
  id: string;
  sha: string;
  ref: string;
  event?: string;
  inputs?: Record<string, unknown>;
  workflows: string[];
  status: 'queued' | 'running' | 'completed';
  conclusion?: 'success' | 'failure' | 'cancelled' | 'abandoned';
  createdAt: string;
  completedAt?: string;
}

export class RunLedger {
  constructor(private dir: string) { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  save(run: RunReceipt) {
    if (!/^[a-f0-9]{32}$/.test(run.id)) throw new Error('Invalid run ID');
    const file = join(this.dir, run.id + '.json');
    writeFileSync(file + '.tmp', JSON.stringify(run), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  get(id: string): RunReceipt | undefined {
    if (!/^[a-f0-9]{32}$/.test(id)) return;
    const file = join(this.dir, id + '.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }
  all(): RunReceipt[] { return readdirSync(this.dir).filter(n => /^[a-f0-9]{32}\.json$/.test(n)).map(n => this.get(n.slice(0, -5))!); }
  abandon() {
    for (const run of this.all()) if (run.status !== 'completed') {
      this.save({ ...run, status: 'completed', conclusion: 'abandoned', completedAt: new Date().toISOString() });
    }
  }
}

export function dispatchEnvironment(ref: string, requested?: unknown): string {
  const lane = ({ main: 'Development', staging: 'Staging', prod: 'Production' } as Record<string, string>)[ref];
  if (!lane) throw new Error('Dispatch requires main, staging or prod');
  if (requested !== undefined && String(requested).toLowerCase() !== lane.toLowerCase()) throw new Error('Environment must match the dispatched branch');
  return lane;
}

// Promotions hold their guest while waiting for an 8-GiB deployment guest.
// Keep the small orchestration jobs from consuming that deployment capacity.
export function runSize(workflows: string[] | undefined, configured: { cpu?: number; ramMb?: number; diskGb?: number }) {
  if (workflows?.length === 1 && /^\.github\/workflows\/(promote-staging|promote-prod|smoke)\.yml$/.test(workflows[0])) {
    return { ...configured, cpu: Math.min(configured.cpu ?? 2, 2), ramMb: Math.min(configured.ramMb ?? 4096, 4096) };
  }
  return configured;
}

export function dispatchInputs(on: unknown, supplied: Record<string, unknown>): Record<string, unknown> {
  const trigger = typeof on === 'object' && on !== null ? (on as any).workflow_dispatch : undefined;
  if (trigger === undefined) throw new Error('Workflow does not support manual dispatch');
  const definitions = trigger?.inputs ?? {};
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(supplied)) if (!(name in definitions)) throw new Error(`Unknown input: ${name}`);
  for (const [name, def] of Object.entries(definitions) as Array<[string, any]>) {
    let value = supplied[name] ?? def.default;
    if (def.required && (value === undefined || value === '')) throw new Error(`Missing input: ${name}`);
    if (value === undefined) continue;
    if (def.type === 'boolean') {
      if (value === 'true') value = true;
      if (value === 'false') value = false;
      if (typeof value !== 'boolean') throw new Error(`Invalid boolean: ${name}`);
    } else if (typeof value !== 'string' || (def.options && !def.options.includes(value))) throw new Error(`Invalid input: ${name}`);
    out[name] = value;
  }
  return out;
}
