import { createHash } from 'node:crypto';

function requireProof(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
export function fixtureId(value: unknown, prefix: 'vol' | 'sbx' | 'vsnap' | 'jfop'): string {
  requireProof(typeof value === 'string' && new RegExp(`^${prefix}_[A-Za-z0-9_-]+$`).test(value), `missing/invalid ${prefix} fixture identity`);
  return value;
}
export function operationId(response: any): string {
  return fixtureId(response?.operation_id ?? response?.operation?.id ?? (response?.kind ? response.id : undefined), 'jfop');
}
export function sandboxHost(row: any): string {
  requireProof(!(row?.hostId && row?.host_id && row.hostId !== row.host_id), 'conflicting sandbox host identities');
  const host = row?.hostId ?? row?.host_id;
  requireProof(typeof host === 'string' && /^host_[A-Za-z0-9_-]+$/.test(host), 'sandbox omitted its host identity');
  return host;
}
export function sandboxReady(row: any): boolean {
  return row?.state === 'running' && row.agent_ready === true && row.runtime_ready !== false;
}

type Placement = { sandbox: string; host: string };
export type AttachmentIdentity = { id: string; epoch: number; sandbox: string; host: string; volume: string; mount: string };
export function attachedIdentity(rows: any, volume: string, mount: string, placements: Placement[]): AttachmentIdentity[] {
  requireProof(Array.isArray(rows) && rows.length === placements.length, 'attachment inventory has missing or extra live records');
  const found = placements.map(({ sandbox, host }) => {
    const matches = rows.filter(row => row.sandbox_id === sandbox && row.host_id === host);
    requireProof(matches.length === 1, 'attachment inventory does not prove each exact host and sandbox');
    const row = matches[0];
    requireProof(typeof row.id === 'string' && row.id.startsWith('vatt_') && row.volume_id === volume
      && row.mount_path === mount && row.driver === 'juicefs' && row.mode === 'rw' && row.state === 'attached'
      && row.detached_at === null && Number.isSafeInteger(row.attach_epoch) && row.attach_epoch > 0,
    'attachment inventory does not prove its exact active JuiceFS session');
    return { id: row.id, epoch: row.attach_epoch, sandbox, host, volume, mount };
  });
  requireProof(new Set(found.map(row => row.id)).size === placements.length, 'duplicate attachment identity');
  return found.sort((a, b) => a.id.localeCompare(b.id));
}
export function detachedIdentity(rows: any, prior: AttachmentIdentity[]): boolean {
  if (!Array.isArray(rows) || !prior.length || rows.some(row => row.detached_at === null)) return false;
  return prior.every(identity => {
    const matches = rows.filter(row => row.id === identity.id);
    return matches.length === 1 && matches[0].state === 'detached' && typeof matches[0].detached_at === 'string'
      && matches[0].volume_id === identity.volume && matches[0].sandbox_id === identity.sandbox
      && matches[0].host_id === identity.host && matches[0].attach_epoch === identity.epoch;
  });
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
export function seedWriterScript(mount: string, writer: number): string {
  return `set -eu\nmkdir ${shellQuote(`${mount}/writer${writer}`)}; i=0
while [ "$i" -lt 100 ]; do printf 'writer=${writer} file=%s\\n' "$i" > ${shellQuote(`${mount}/writer${writer}`)}/$i; i=$((i+1)); done
sync`;
}
/** Hash the declared bytes and paths, not just equality between two hosts
 * which could agree on the same incomplete view. */
export function expectedWriterChecksum(): string {
  const files = [0, 1].flatMap(writer => Array.from({ length: 100 }, (_, file) => ({
    path: `writer${writer}/${file}`, content: `writer=${writer} file=${file}\n`,
  }))).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = files.map(file => `${createHash('sha256').update(file.content).digest('hex')}  ${file.path}\n`).join('');
  return createHash('sha256').update(manifest).digest('hex');
}
export function checksumScript(mount: string): string {
  return `set -eu
cd ${shellQuote(mount)}
paths=$(mktemp); sums=$(mktemp)
trap 'rm -f "$paths" "$sums"' EXIT
find writer0 writer1 -type f > "$paths"
test "$(wc -l < "$paths")" -eq 200
LC_ALL=C sort "$paths" -o "$paths"
xargs sha256sum < "$paths" > "$sums"
digest=$(sha256sum "$sums")
printf '%s\\n' "\${digest%% *}"`;
}
