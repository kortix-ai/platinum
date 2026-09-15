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

export function directionalWriteScript(mount: string, direction: 'a-to-b' | 'b-to-a'): string {
  const file = `${mount}/directional/${direction}`;
  return `set -eu
mkdir -p ${shellQuote(`${mount}/directional`)}
printf 'direction=${direction} version=1\\n' > ${shellQuote(file)}
sync
sha256sum ${shellQuote(file)} | awk '{print $1}'`;
}

export function directionalReadScript(mount: string, direction: 'a-to-b' | 'b-to-a'): string {
  const file = `${mount}/directional/${direction}`;
  return `set -eu
test -f ${shellQuote(file)}
test "$(cat ${shellQuote(file)})" = 'direction=${direction} version=1'
sha256sum ${shellQuote(file)} | awk '{print $1}'`;
}

export function expectedDirectionalChecksum(direction: 'a-to-b' | 'b-to-a'): string {
  return createHash('sha256').update(`direction=${direction} version=1\n`).digest('hex');
}

/** Require a guest-side primitive that can flush a file before acknowledging it. */
export function writerDurabilityProbe(mount: string): string {
  return `set -eu
command -v cmp >/dev/null 2>&1
probe=${shellQuote(`${mount}/.fsync-probe`)}
printf probe > "$probe"
if command -v python3 >/dev/null 2>&1 && python3 - "$probe" <<'PY'
import os, sys
fd = os.open(sys.argv[1], os.O_WRONLY)
os.fsync(fd)
os.close(fd)
PY
then printf python3
elif command -v sync >/dev/null 2>&1 && sync -f "$probe" 2>/dev/null
then printf sync-f
else rm -f "$probe"; exit 42
fi
rm -f "$probe"`;
}

export function liveWriterScript(mount: string, writer: number, durability: 'python3' | 'sync-f'): string {
  const dir = `${mount}/live-writer${writer}`;
  const ack = `${mount}/.live-writer${writer}.ack`;
  const flushFile = durability === 'python3'
    ? (path: string) => `python3 - ${path} <<'PY'\nimport os, sys\nfd = os.open(sys.argv[1], os.O_WRONLY)\nos.fsync(fd)\nos.close(fd)\nPY`
    : (path: string) => `sync -f ${path}`;
  return `set -eu
mkdir -p ${shellQuote(dir)}
i=0
while :; do
  i=$((i+1)); seq=$(printf '%08d' "$i")
  tmp=${shellQuote(`${dir}/.sequence`)}."$seq".next
  printf 'writer=${writer} sequence=%s\\n' "$seq" > "$tmp"
  ${flushFile('"$tmp"')}
  mv "$tmp" ${shellQuote(`${dir}/sequence-`)}"$seq"
  printf '%s\\n' "$i" > ${shellQuote(`${ack}.next`)}
  ${flushFile(`${ack}.next`)}
  mv ${shellQuote(`${ack}.next`)} ${shellQuote(ack)}
  sleep .05
done`;
}

export function acknowledgedSequenceScript(mount: string, writer: number): string {
  return `set -eu
ack=${shellQuote(`${mount}/.live-writer${writer}.ack`)}
test -s "$ack"
seq=$(cat "$ack")
case "$seq" in ''|*[!0-9]*) exit 41;; esac
test "$seq" -ge 1
printf '%s\\n' "$seq"`;
}

/** Verify every exact immutable file in an acknowledged prefix. Extra files are allowed. */
export function liveWriterPrefixChecksumScript(mount: string, writer: number, acknowledged: number): string {
  if (!Number.isSafeInteger(acknowledged) || acknowledged < 1) throw new Error('acknowledged sequence must be a positive integer');
  const dir = `${mount}/live-writer${writer}`;
  return `set -eu
dir=${shellQuote(dir)}
expected=$(mktemp)
trap 'rm -f "$expected"' EXIT
seq=1
while [ "$seq" -le ${acknowledged} ]; do
  name=$(printf '%08d' "$seq")
  file="$dir/sequence-$name"
  test -f "$file"
  printf 'writer=${writer} sequence=%s\\n' "$name" > "$expected"
  cmp -s "$expected" "$file"
  seq=$((seq+1))
done
printf '%s\\n' ${acknowledged}`;
}

export function liveWriterState(info: { running?: boolean; pid?: number; handle?: string; timed_out?: boolean }, acknowledged: number): boolean {
  return info.running === true && Number.isSafeInteger(info.pid) && info.pid > 0
    && typeof info.handle === 'string' && /^proc_[A-Za-z0-9_-]+$/.test(info.handle)
    && info.timed_out !== true && Number.isSafeInteger(acknowledged) && acknowledged >= 1;
}

export function liveWriterAdvanced(info: { running?: boolean; pid?: number; handle?: string; timed_out?: boolean },
  expected: { pid: number; handle: string }, before: number, after: number): boolean {
  return liveWriterState(info, after) && info.pid === expected.pid && info.handle === expected.handle && after > before;
}

export async function pollLiveWriterProgress(expected: { pid: number; handle: string }, baseline: number,
  sample: () => Promise<{ info: { running?: boolean; pid?: number; handle?: string; timed_out?: boolean }; acknowledged: number }>,
  options: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<number> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 250;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const sampleRemaining = deadline - now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sampled: { info: { running?: boolean; pid?: number; handle?: string; timed_out?: boolean }; acknowledged: number };
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('checkpoint writer progress sample exceeded its deadline')), sampleRemaining);
      });
      sampled = await Promise.race([sample(), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (now() >= deadline) throw new Error(`checkpoint writer acknowledgement did not advance within ${timeoutMs}ms`);
    const { info, acknowledged } = sampled;
    if (info.running !== true || info.pid !== expected.pid || info.handle !== expected.handle || info.timed_out === true) {
      throw new Error('checkpoint writer did not remain the same running managed process');
    }
    if (!Number.isSafeInteger(acknowledged) || acknowledged < 1) throw new Error('checkpoint writer acknowledgement is invalid');
    if (acknowledged < baseline) throw new Error('checkpoint writer acknowledgement regressed below its post-checkpoint baseline');
    if (liveWriterAdvanced(info, expected, baseline, acknowledged)) return acknowledged;
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(pollMs, remaining));
  }
  throw new Error(`checkpoint writer acknowledgement did not advance within ${timeoutMs}ms`);
}
