// The login of an app's image, for a registry that gives it only to who signs in.
//
// It belongs to the app and to one repository. A release says with `username` that its image
// needs one, and never has the password: it is asked for when the image is pulled, so a new
// password is used by every release, and one that was taken away by none.
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { refused } from '../buildToken';
import { db } from '../db/client';
import { namedImage } from '../imageRef';
import { decrypt } from '../secrets';
import { apps, type AppSource } from './schema';

/** Whether two images are certain to be in one repository, however they are written. */
const sameRepository = (a: string, b: string): boolean => {
  const x = namedImage(a), y = namedImage(b);
  return !!x && !!y && x.repository === y.repository;
};

/**
 * The source an app is to have, with the login it `had`, if that is for the same repository. It is sent to no other. A
 * user name comes with a password or not at all: that of a release an app goes back to says only what the release needs.
 */
export function keepLogin(source: AppSource, had: AppSource | null | undefined): AppSource {
  if (source.kind !== 'image') return source;
  const { username: _user, token_enc: _password, ...image } = source;
  if (had?.kind !== 'image' || !had.token_enc || !sameRepository(source.image, had.image)) return image;
  return { ...image, username: had.username, token_enc: had.token_enc };
}

/** The source without the password: what a release and a deleted app keep. */
export function withoutPassword(source: AppSource): AppSource {
  if (source.kind !== 'image' || !source.token_enc) return source;
  const { token_enc: _password, ...rest } = source;
  return rest;
}

/** Why an image cannot be pulled any more, in the words the owner reads. The host passes them on (host-agent registry_login.go). */
export const loginGone = (repository: string): string => `the login for ${repository} was removed from the app`;
export const LOGIN_HINT = 'Save a login for the image, then deploy again.';

/** The login an app has now for the repository of `image`, still sealed, or null. */
export function loginOf(source: AppSource | null | undefined, image: string) {
  if (source?.kind !== 'image' || source.username === undefined || !source.token_enc || !sameRepository(source.image, image)) return null;
  return { username: source.username, sealed: source.token_enc };
}

const NOT_YOURS = { status: 404, body: { error: 'no such build', code: 'not_found' } } as const;
const AskZ = z.object({ commandId: z.string().min(1).max(64) }).strict();

/**
 * The login of the image that `hostId` is building, for its pull alone: once for each run of the command, to the host
 * that runs it now. Whoever else asks, and whatever else they ask for, gets the one answer that says nothing. A 409 is
 * for that host alone and final: it says it as it is, and after any other failure it can ask again.
 *
 * It is read from the app as it is now, not as it was when the build was queued: a new password is used, and one that
 * was taken away, or is for another repository by now, is not given.
 */
export async function buildLogin(hostId: string, asked: unknown): Promise<{ status: number; body: Record<string, string> }> {
  const ask = AskZ.safeParse(asked);
  if (!ask.success) return NOT_YOURS;
  // Taken in one statement, so two that ask at once are not both answered. A retry has another picked_at. A release
  // can have ended a moment before its build is.
  const its = sql`id = ${ask.data.commandId} AND host_id = ${hostId} AND op = 'template.build_from_image' AND payload->'login' = 'true'::jsonb`;
  const [run] = await db.execute(sql`
    UPDATE host_commands SET payload = payload || jsonb_build_object('loginGiven', extract(epoch FROM picked_at)::text, 'givenAt', extract(epoch FROM clock_timestamp()))
     WHERE ${its} AND status = 'in_progress' AND finished_at IS NULL
       AND payload->>'loginGiven' IS DISTINCT FROM extract(epoch FROM picked_at)::text AND picked_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = payload->>'appId' AND d.template_id = payload->>'templateId' AND d.status IN ('cancelled', 'failed'))
    RETURNING payload->>'appId' AS app, payload->>'image' AS image`) as unknown as { app: string | null; image: string | null }[];
  if (!run) {
    const [known] = await db.execute(sql`SELECT 1 FROM host_commands WHERE ${its} AND status <> 'pending'`) as unknown as unknown[];
    return known ? refused('the login of the image was given to this build already, or the build has ended', 'not_given') : NOT_YOURS;
  }
  const { OWN_STORE_FENCE } = await import('../api/templates');
  const image = run.image?.replace(OWN_STORE_FENCE, ''), named = image ? namedImage(image) : null;
  if (!run.app || !named) return NOT_YOURS;
  const [app] = await db.select({ source: apps.source, deletedAt: apps.deletedAt }).from(apps).where(eq(apps.id, run.app)).limit(1);
  const login = app && !app.deletedAt ? loginOf(app.source, named.image) : null;
  if (!login) return refused(loginGone(named.repository), 'login_gone');
  let password: string;
  try { password = decrypt(login.sealed); }
  catch { return refused(`the login for ${named.repository} cannot be read any more`, 'login_unreadable'); }
  return { status: 200, body: { repository: named.repository, username: login.username, password } };
}
