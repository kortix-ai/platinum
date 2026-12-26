// A piece of a file in an app's VM, as its guest agent sends it: over the VM's
// host as invmAgent.ts readFileStream does, but without the database, and never
// more than was asked for. The guest is not trusted: what it says is checked,
// and what it sends is counted as it comes.
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { VSOCK_PROXY_TOKEN_EXPORT, vsockProxyTLSOpts } from '../vsockTls';

const GUEST_PORT = 18047;
const ACK_MAX = 64 * 1024;
/** No log is this long. A guest that says so is not believed, and what is counted from its sizes stays a number the store takes. */
const SIZE_MAX = 2 ** 40;
/** One read, from the dial to its last byte. */
export const READ_MS = 5_000;

export type Piece = {
  /** The whole file's size, as the guest says. */
  size: number;
  bytes: Uint8Array;
};
/** `host`: where the VM's host answers, `https://ip:port`. Not used where the VM's socket is on this machine. */
export type GuestVm = { sandbox: string; host: string | null };

/**
 * Bytes `offset` to `offset + limit` of `path`, or fewer where the file ends.
 * Throws for anything else: a VM or host that does not answer in time, a file
 * that is not there, an answer that makes no sense, a guest agent from before it
 * could send a piece.
 */
export async function readPiece(vm: GuestVm, path: string, offset: number, limit: number, signal?: AbortSignal): Promise<Piece> {
  return ask(vm, { op: 'read_file', path, offset, limit }, limit, (ack) => {
    // The guest leaves out what is 0, and says `eof` whenever it was asked for a piece and sends none.
    const n = ack.returned ?? 0;
    if (ack.returned === undefined && ack.eof !== true) throw new Error('the guest agent cannot send a piece of a file');
    if (!Number.isSafeInteger(n) || n < 0 || n > limit) throw new Error('the guest agent sent another size than was asked for');
    return n;
  }, signal);
}

/** A small file whose size says nothing, as those in /proc: all of it, which is at most `max` bytes. */
export async function readSmall(vm: GuestVm, path: string, max: number, signal?: AbortSignal): Promise<string> {
  const r = await ask(vm, { op: 'read_file', path }, max + 1, () => null, signal);
  if (r.bytes.length > max) throw new Error('the file is longer than it should be');
  return Buffer.from(r.bytes).toString('utf8');
}

type Ack = { ok?: boolean; error?: string; size?: number; returned?: number; eof?: boolean };
/** `sends`: how many bytes follow the ack, or null: until the guest is done, and never more than `max`. */
async function ask(vm: GuestVm, req: object, max: number, sends: (ack: Ack) => number | null, outer?: AbortSignal): Promise<Piece> {
  const timeout = AbortSignal.timeout(READ_MS), signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  const body = Buffer.from(JSON.stringify(req)), frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  const from = existsSync(socketOf(vm)) ? overSocket(vm, frame, signal) : overHost(vm, frame, signal);
  const parts: Uint8Array[] = [];
  let have = 0, ack: Ack | null = null, need: number | null = 4, head = 0;
  try {
    for await (const part of from) {
      parts.push(part);
      have += part.length;
      while (need !== null && have >= need) {
        if (ack) return finish();
        const all = Buffer.concat(parts, have);
        parts.splice(0, parts.length, all);
        const n = all.readUInt32BE(0);
        if (n > ACK_MAX) throw new Error('the guest agent sent an answer that is too long');
        if (have < 4 + n) { need = 4 + n; continue; }
        head = 4 + n;
        ack = JSON.parse(all.toString('utf8', 4, head)) as Ack;
        if (!ack || typeof ack !== 'object' || ack.ok !== true) throw new Error(`the guest agent refused: ${String(ack?.error ?? 'no reason').slice(0, 200)}`);
        const more = sends(ack);
        need = more === null ? null : head + more;
      }
      if (ack && need === null && have - head >= max) return finish();
    }
  } catch (e) {
    if (timeout.aborted) throw new Error(`no answer within ${READ_MS / 1000} s`);
    throw e;
  }
  if (timeout.aborted) throw new Error(`no answer within ${READ_MS / 1000} s`);
  if (!ack || need !== null) throw new Error('the answer was cut off');
  return finish();

  function finish(): Piece {
    const size = ack!.size ?? 0;
    if (!Number.isSafeInteger(size) || size < 0 || size > SIZE_MAX) throw new Error('the guest agent sent a size that is none');
    return { size, bytes: new Uint8Array(Buffer.concat(parts, have).subarray(head, need ?? head + Math.min(max, have - head))) };
  }
}

async function* overHost(vm: GuestVm, frame: Uint8Array, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  if (!vm.host) throw new Error('the VM has no host');
  const done = new AbortController();
  const r = await fetch(`${vm.host}/v1/vsock-rpc-stream/${encodeURIComponent(vm.sandbox)}`, {
    method: 'POST', body: frame, redirect: 'error', decompress: false,
    headers: { authorization: `Bearer ${VSOCK_PROXY_TOKEN_EXPORT}`, 'content-type': 'application/octet-stream' },
    signal: AbortSignal.any([signal, done.signal]),
    // @ts-ignore Bun pin
    tls: await vsockProxyTLSOpts(),
  });
  // Left early or not, the connection to the guest ends with this.
  try {
    if (!r.ok || !r.body) throw new Error(`the host answered ${r.status}`);
    yield* r.body as unknown as AsyncIterable<Uint8Array>;
  } finally { done.abort(); }
}

const socketOf = (vm: GuestVm) => join(process.env.PT_VM_DATA_ROOT ?? '/var/platinum/data/vms', vm.sandbox, 'vsock.sock');
async function* overSocket(vm: GuestVm, frame: Uint8Array, signal: AbortSignal): AsyncGenerator<Uint8Array> {
  const sock = connect(socketOf(vm));
  const stop = () => sock.destroy(new Error('the read was given up'));
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    sock.write(`CONNECT ${GUEST_PORT}\n`);
    let line = Buffer.alloc(0), open = false;
    for await (const part of sock as AsyncIterable<Buffer>) {
      if (open) { yield part; continue; }
      line = Buffer.concat([line, part]);
      const nl = line.indexOf(10);
      if (nl < 0 ? line.length > 4096 : !line.toString('latin1').startsWith('OK ')) throw new Error('the VM did not take the call');
      if (nl < 0) continue;
      open = true;
      sock.write(frame);
      if (line.length > nl + 1) yield line.subarray(nl + 1);
    }
  } finally { signal.removeEventListener('abort', stop); sock.destroy(); }
}
