// Writing the login files (files.ts) into a sandbox once its guest is up.

import { eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { sandboxes } from '../../db/schema';
import { execInvm, writeFile } from '../../invmAgent';
import { loginFiles, type ChatgptDelivery } from './files';

/** Run `fn` once the sandbox first reports running with an address. Gives up on a failed start, a delete, or the deadline. */
export async function whenSandboxUp(sandboxId: string, deadlineMs: number, fn: () => Promise<void>): Promise<'ran' | 'gone' | 'timeout'> {
  const from = Date.now();
  while (Date.now() - from < deadlineMs) {
    // Three columns, not the row: this runs every 50 ms for the first 30 s,
    // and a full row carries env_vars and metadata, hundreds of KB on some.
    const [s] = await db.select({ state: sandboxes.state, internalIp: sandboxes.internalIp, deletedAt: sandboxes.deletedAt })
      .from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (s?.state === 'running' && s.internalIp) { await fn(); return 'ran'; }
    if (!s || s.state === 'failed-start' || s.deletedAt) return 'gone';
    await Bun.sleep(Date.now() - from < 30_000 ? 50 : 1000);
  }
  return 'timeout';
}

/**
 * Write a create's login files. The create awaits this when it waits for the
 * sandbox, so an agent started right after the answer finds its login. Never
 * throws: a sandbox without the file still runs, and its agent says it is not
 * signed in.
 */
export async function deliverChatgptLogins(sandboxId: string, deliveries: ChatgptDelivery[], env: Record<string, string>): Promise<void> {
  const files = loginFiles(deliveries, env);
  if (!files.length) return;
  try {
    const how = await whenSandboxUp(sandboxId, 5 * 60_000, async () => {
      for (const f of files) {
        let content = f.content;
        if (f.keepOthers) {
          // OpenCode keeps every provider's login in one file: an image may come with others.
          const had = await execInvm(sandboxId, ['cat', f.path], 5000).then((r) => JSON.parse(r.stdout ?? '')).catch(() => null);
          if (had !== null && typeof had === 'object' && !Array.isArray(had)) content = JSON.stringify({ ...had, ...JSON.parse(f.content) }, null, 2);
        }
        await writeFile(sandboxId, f.path, new TextEncoder().encode(content), 0o600, 15_000);
      }
    });
    if (how === 'timeout') console.warn(`[chatgpt] ${sandboxId} did not come up in time for its login files`);
  } catch (e: any) {
    console.warn(`[chatgpt] login files not written to ${sandboxId}: ${e?.message ?? e}`);
  }
}
