// A shared volume's reach for the block sweep (sweep.ts SweepIO.sharedReach):
// every chunk the volume can still read (its head, its snapshots, its
// history), as the metadata service lists it (GET /v1/volumes/{vol}/reach,
// hosts/sharedfs/internal/fileapi/format2.go). A shared volume stores its
// chunks in its org's store of the block volumes, in format 2 (a recipe per
// chunk, keyed by the chunk's sha256, naming its packs), so the sweep keeps
// them exactly as it keeps a chunked volume's blocks.
//
// The body is one sha256 hex per line and ends with the line "end": a body
// cut short (the service failed mid-walk, the connection dropped) has no
// "end" and throws, so the org's sweep aborts before it deletes anything.

import { SweepAbort } from './sweep';
import { call } from './sharedfsFiles';

const SHA = 32;
/** Shas handed to the sweep at once. */
const BATCH = 4096;
/** A volume's reach is a walk of its whole history: give it an hour. */
const REACH_TIMEOUT_MS = 3_600_000;

export async function* sharedfsReach(volumeId: string, fetchReach: (id: string) => Promise<Response> = defaultFetch): AsyncGenerator<Buffer> {
  let res: Response;
  try {
    res = await fetchReach(volumeId);
  } catch (e: any) {
    throw new SweepAbort(`shared volume ${volumeId}: reach not read: ${e?.message ?? e}`);
  }
  if (!res.body) throw new SweepAbort(`shared volume ${volumeId}: empty reach answer`);
  const dec = new TextDecoder();
  let rest = '';
  let ended = false;
  let out = Buffer.allocUnsafe(BATCH * SHA);
  let n = 0;
  const take = (line: string): void => {
    if (ended) throw new SweepAbort(`shared volume ${volumeId}: reach goes on after its end`);
    if (line === 'end') { ended = true; return; }
    if (line.length !== 64 || out.write(line, n * SHA, SHA, 'hex') !== SHA) throw new SweepAbort(`shared volume ${volumeId}: malformed sha in reach`);
    n++;
  };
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    rest += dec.decode(part, { stream: true });
    let i: number;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i);
      rest = rest.slice(i + 1);
      if (line) take(line);
      if (n === BATCH) { yield out; out = Buffer.allocUnsafe(BATCH * SHA); n = 0; }
    }
  }
  rest += dec.decode();
  if (rest) take(rest);
  if (!ended) throw new SweepAbort(`shared volume ${volumeId}: reach cut short`);
  if (n) yield out.subarray(0, n * SHA);
}

const defaultFetch = (id: string) => call('GET', id, 'reach', {}, { timeoutMs: REACH_TIMEOUT_MS });
