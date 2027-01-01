// The repository token of a build.
//
// A host that asks for it when the build starts (metadata.repoTokenV, host-agent repo_token.go) gets
// it from buildToken. Its command then says only that there is one, sealed. Any other host gets it
// with the command, as before.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { decrypt, encrypt, type EncryptedSecret } from './secrets';

/** The fields of a git build's command that say its token, for a host that asks for it or not. `tokenGiven` is the run that was told it, '' for none yet. */
export const tokenPayload = (token: string | undefined, asked: boolean): { token: string; tokenSealed?: EncryptedSecret; tokenGiven?: string } =>
  (token && asked ? { token: '', tokenSealed: encrypt(token), tokenGiven: '' } : { token: token ?? '' });

/** The token a build's host was told, to be masked in what it says: '' when it was told none, null when it was and it cannot be read any more. */
export function tokenOf(payload: unknown): string | null {
  const p = (payload ?? {}) as { token?: string; tokenSealed?: EncryptedSecret; tokenGiven?: string };
  return p.tokenSealed ? opened(p.tokenSealed) ?? (p.tokenGiven ? null : '') : p.token ?? '';
}

function opened(sealed: EncryptedSecret): string | null {
  try { return decrypt(sealed); } catch { return null; }
}

const AskZ = z.object({ commandId: z.string().min(1).max(64) }).strict();
export const refused = (error: string, code: string) => ({ status: 409, body: { error, code } });

/**
 * The token of the build that `hostId` runs, once for each run of the command. A 409 is final, and the host says it as
 * it is: any other refusal it takes for that of a control plane which does not know the question, and asks again.
 * Null when this is no git build of that host.
 */
export async function buildToken(hostId: string, asked: unknown): Promise<{ status: number; body: Record<string, string> } | null> {
  const ask = AskZ.safeParse(asked);
  if (!ask.success) return null;
  const its = sql`id = ${ask.data.commandId} AND host_id = ${hostId} AND op = 'template.build_from_git'`;
  return db.transaction(async (tx) => {
    // The row is locked, so two that ask at once are not both answered. A retry has another picked_at.
    const [run] = await tx.execute(sql`
      SELECT payload->'tokenSealed' AS sealed FROM host_commands
       WHERE ${its} AND jsonb_typeof(payload->'tokenSealed') = 'object' AND status = 'in_progress' AND finished_at IS NULL
         AND payload->>'tokenGiven' IS DISTINCT FROM extract(epoch FROM picked_at)::text AND picked_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = payload->>'appId' AND d.template_id = payload->>'templateId' AND d.status IN ('cancelled', 'failed'))
       FOR UPDATE`) as unknown as { sealed: EncryptedSecret }[];
    if (!run) {
      const [known] = await tx.execute(sql`SELECT 1 FROM host_commands WHERE ${its} AND (finished_at IS NOT NULL OR payload ? 'tokenSealed')`) as unknown as unknown[];
      return known ? refused('the token of the repository was given to this build already, or the build has ended', 'not_given') : null;
    }
    const token = opened(run.sealed);
    if (!token) return refused('the token of the repository that this build was queued with cannot be read any more: start the build again', 'token_unreadable');
    await tx.execute(sql`UPDATE host_commands SET payload = payload || jsonb_build_object('tokenGiven', extract(epoch FROM picked_at)::text, 'givenAt', extract(epoch FROM clock_timestamp())) WHERE ${its}`);
    return { status: 200, body: { token } };
  });
}
