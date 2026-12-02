// POST /:id/stop and /:id/pause: `{"memory":"discard"}` (or `?memory=discard`)
// stops without a memory image, so the next start cold-boots the kept disk. It
// is for a box whose own memory is the problem: a workload that filled RAM and
// swap, or a wedged process. A memory resume brings that state straight back
// (prod 2026-11-28: 40 runaway processes came back on every start of one box for
// two days). "keep", the default, is the stop as before. null = not a value we know.
export async function stopMemoryOption(c: { req: { json(): Promise<unknown>; query(name: string): string | undefined } }): Promise<'keep' | 'discard' | null> {
  const body = (await c.req.json().catch(() => ({}))) as { memory?: unknown } | null;
  const v = body?.memory ?? c.req.query('memory');
  if (v === undefined || v === null || v === '' || v === 'keep') return 'keep';
  if (v === 'discard') return 'discard';
  return null;
}
