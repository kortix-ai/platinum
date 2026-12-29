// The repository token of a build.
//
// A host that asks for it when the build starts (metadata.repoTokenV, host-agent repo_token.go) gets
// it from buildToken. Its command then says only that there is one, sealed. Any other host gets it
// with the command, as before.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from './db/client';
import { decrypt, encrypt, type EncryptedSecret } from './secrets';

/** The fields of a git build's command that say its token, for a host that asks for it or not. */
export const tokenPayload = (token: string | undefined, asked: boolean): { token: string; tokenSealed?: EncryptedSecret } =>
  (token && asked ? { token: '', tokenSealed: encrypt(token) } : { token: token ?? '' });

/** The token a build's command was given, either way, or ''. */
export function tokenOf(payload: unknown): string {
  const p = (payload ?? {}) as { token?: string; tokenSealed?: EncryptedSecret };
  return p.tokenSealed ? decrypt(p.tokenSealed) : p.token ?? '';
}

const AskZ = z.object({ commandId: z.string().min(1).max(64) }).strict();

/** The token of the build that `hostId` runs, once for each run of the command. Null when that is no such build. */
export async function buildToken(hostId: string, asked: unknown): Promise<{ status: number; body: Record<string, string> } | null> {
  const ask = AskZ.safeParse(asked);
  if (!ask.success) return null;
  // One statement, and a retry has another picked_at: see apps/imageLogin.ts buildLogin.
  const [run] = await db.execute(sql`
    UPDATE host_commands SET payload = payload || jsonb_build_object('tokenGiven', extract(epoch FROM picked_at)::text)
     WHERE id = ${ask.data.commandId} AND host_id = ${hostId} AND op = 'template.build_from_git'
       AND jsonb_typeof(payload->'tokenSealed') = 'object' AND status = 'in_progress' AND finished_at IS NULL
       AND payload->>'tokenGiven' IS DISTINCT FROM extract(epoch FROM picked_at)::text AND picked_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = payload->>'appId' AND d.template_id = payload->>'templateId' AND d.status IN ('cancelled', 'failed'))
    RETURNING payload`) as unknown as { payload: unknown }[];
  return run ? { status: 200, body: { token: tokenOf(run.payload) } } : null;
}
