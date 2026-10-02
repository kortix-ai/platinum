// Upload plans: what they reserve against the stored-bytes budget, how their
// org slots are given back, and cancel. Found by the 2026-09-30 bug hunt:
// abandoned plans reserved their declared size for two days (later uploads
// 403'd), and a failed or killed upload held one of the org's four upload
// slots until it lapsed, with no way to cancel it.
import { ApiError, expectError } from '../lib/api';
import type { Ctx, Scenario } from '../lib/harness';
import { bytes, chunks, MiB, sha256 } from '../lib/util';

type Plan = Parameters<Ctx['api']['uploadPlan']>[1];

/** Plan, waiting out another run's hold on the org's upload slots (429). */
async function planWhenFree(ctx: Ctx, vol: string, plan: Plan, waitMs = 120_000) {
  const end = Date.now() + waitMs;
  for (;;) {
    try { return await ctx.api.uploadPlan(vol, plan); } catch (e) {
      if (!(e instanceof ApiError && e.status === 429) || Date.now() > end) throw e;
      await Bun.sleep(Math.min(15, Number(e.body?.retryAfterSeconds ?? 5)) * 1000);
    }
  }
}

const abandoned: Scenario = {
  id: 'up-abandoned-plan-reservation', title: 'a plan reserves only the blocks it can write; cancel frees its slot and its bytes', tags: ['api'],
  async run(ctx) {
    const v = await ctx.volume();
    const cancelAll = async () => { for (const u of (await ctx.api.listUploads(v.id)).uploads) await ctx.api.cancelUpload(v.id, u.upload_id).catch(() => {}); };
    ctx.defer(cancelAll);

    // One stored block; a plan naming it over and over declares the volume's
    // whole size but can write nothing.
    const block = bytes(0x5eed, MiB);
    await ctx.api.write(v.id, '/seed.bin', block);
    const n = Math.floor(v.size_limit_bytes / MiB);
    const known: Plan = { overwrite: true, files: [{ path: '/dup.bin', size: n * MiB, blocks: Array(n).fill(sha256(block)) }] };
    const held: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = await planWhenFree(ctx, v.id, known);
      ctx.eq(p.missing.length, 0, `abandoned plan ${i + 1} has nothing to send`);
      ctx.eq(p.reserved_bytes, 0, `abandoned plan ${i + 1} of ${n} MiB reserves nothing`);
      held.push(p.upload_id);
    }
    // Declared, those three hold three times the volume's size: the old
    // reservation refused this one with quota_exceeded (stored_bytes).
    const fourth = await planWhenFree(ctx, v.id, known);
    held.push(fourth.upload_id);
    const listed = (await ctx.api.listUploads(v.id)).uploads;
    ctx.eq(listed.map((u) => u.upload_id).sort(), [...held].sort(), 'the open plans are listed');
    ctx.eq(listed.map((u) => u.reserved_bytes), [0, 0, 0, 0], 'none of them reserves a byte');

    // The org's slots are full now (4 per gateway): refused with the plans
    // that hold them, until one is cancelled.
    const full = await expectError(() => ctx.api.uploadPlan(v.id, known), 429, 'rate_limited');
    ctx.check(Number(full.body?.retryAfterSeconds) <= 15, `retry hint is short (${full.body?.retryAfterSeconds})`);
    const holders: string[] = (full.body?.uploads ?? []).map((u: any) => u.upload_id);
    ctx.check(held.every((id) => holders.includes(id)), `the refusal names the uploads holding the slots (${holders})`);
    const c = await ctx.api.cancelUpload(v.id, held[0]);
    ctx.eq([c.cancelled, c.staged_bytes], [true, 0], 'cancel frees the plan; it staged nothing');
    ctx.eq((await ctx.api.cancelUpload(v.id, held[0])).cancelled, true, 'cancel again is a no-op');
    await expectError(() => ctx.api.uploadBlock(v.id, held[0], sha256(block), block), 404, 'not_found');
    const again = await planWhenFree(ctx, v.id, known, 30_000);
    await ctx.api.cancelUpload(v.id, again.upload_id);
    for (const id of held.slice(1)) await ctx.api.cancelUpload(v.id, id);
    ctx.eq((await ctx.api.listUploads(v.id)).uploads.length, 0, 'every plan is gone after cancel');

    // Fresh bytes: the plan reserves exactly them; cancelling after one block
    // keeps only that block reserved (it sits in the store until the sweep).
    const fresh = bytes(Date.now() & 0xffff, 2 * MiB + 5);
    const parts = chunks(fresh);
    const p = await planWhenFree(ctx, v.id, { overwrite: true, files: [{ path: '/fresh.bin', size: fresh.length, blocks: parts.map(sha256) }] });
    ctx.eq(p.reserved_bytes, fresh.length, 'a fresh plan reserves its missing bytes');
    await ctx.api.uploadBlock(v.id, p.upload_id, sha256(parts[0]), parts[0]);
    ctx.eq((await ctx.api.cancelUpload(v.id, p.upload_id)).staged_bytes, MiB, 'cancel reports the one block staged');
    await expectError(() => ctx.api.uploadCommit(v.id, p.upload_id), 404, 'not_found');
  },
};

const refused: Scenario = {
  id: 'up-refused-commit-frees-slot', title: 'a commit refused for good (path conflict) gives its plan back', tags: ['api'],
  async run(ctx) {
    const v = await ctx.volume();
    await ctx.api.write(v.id, '/g', 'a file, not a directory');
    const data = bytes(0xabc, 100);
    const p = await planWhenFree(ctx, v.id, { overwrite: true, files: [{ path: '/g/x', size: data.length, blocks: [sha256(data)] }] });
    ctx.defer(() => ctx.api.cancelUpload(v.id, p.upload_id).catch(() => {}));
    for (const sha of p.missing) await ctx.api.uploadBlock(v.id, p.upload_id, sha, data);
    const e = await expectError(() => ctx.api.uploadCommit(v.id, p.upload_id), 409, 'not_a_directory');
    ctx.eq(e.body?.upload_released, true, 'the refusal says the plan is gone');
    ctx.eq((await ctx.api.listUploads(v.id)).uploads.length, 0, 'the refused plan no longer holds a slot');
    await expectError(() => ctx.api.uploadCommit(v.id, p.upload_id), 404, 'not_found');
  },
};

export const uploadScenarios: Scenario[] = [abandoned, refused];
