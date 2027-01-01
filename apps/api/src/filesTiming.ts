// Where a sandbox files request spent its time, for a caller that asks.
//
// A request carrying `x-pt-timing: 1` gets a Server-Timing header on its answer:
//
//   mw;dur=…              arrival to the handler: auth, org gates, region routing
//   row;dur=…;desc=…      the sandbox row: `db` (read per request), `hit` (row cache),
//                         `miss` (row cache, read now), `prefetch` (read as the request arrived)
//   spool;dur=…           a write's body received onto the control plane's spool
//   op;dur=…;desc=…       the guest operation through the host, to the answer's headers;
//                         desc says whether the host address was cached (`route-hit`/`route-miss`)
//
// Nothing is recorded or sent for any other request. Durations are milliseconds
// on this process's monotonic clock; a streamed read's `op` ends at its headers,
// before its body.

export const FILES_TIMING_HEADER = 'x-pt-timing';

type Mark = { name: string; at: number; desc?: string };
type Timing = { start: number; marks: Mark[]; opDesc?: string };

const KEY = 'filesTiming';

/** Start timing this request if it asked (x-pt-timing: 1). `start` is its arrival (performance.now()). */
export function filesTimingStart(c: any, start: number): void {
  if (c.req.header(FILES_TIMING_HEADER) !== '1') return;
  c.set(KEY, { start, marks: [] } satisfies Timing);
}

/** Close the phase `name` now. A no-op unless the request asked for timing. */
export function filesMark(c: any, name: string, desc?: string): void {
  const t = c.get(KEY) as Timing | undefined;
  if (t) t.marks.push({ name, at: performance.now(), desc });
}

/** Describe the guest operation phase (`op`), whose end is the answer itself. */
export function filesOpDesc(c: any, desc: string): void {
  const t = c.get(KEY) as Timing | undefined;
  if (t) t.opDesc = desc;
}

/** The Server-Timing value for this request, or null when it did not ask or never reached a files handler. */
export function filesTimingValue(c: any, end: number = performance.now()): string | null {
  const t = c.get(KEY) as Timing | undefined;
  if (!t || t.marks.length === 0) return null;
  const parts: string[] = [];
  let prev = t.start;
  for (const m of t.marks) {
    parts.push(entry(m.name, m.at - prev, m.desc));
    prev = m.at;
  }
  parts.push(entry('op', end - prev, t.opDesc));
  return parts.join(', ');
}

function entry(name: string, ms: number, desc?: string): string {
  return `${name};dur=${Math.max(0, ms).toFixed(1)}${desc ? `;desc=${desc}` : ''}`;
}
