// The login of an app's image, for a registry that gives it only to who signs in.
//
// It belongs to the app and to one repository. A release says with `username` that its image
// needs one, and never has the password: it is asked for when the image is pulled, so a new
// password is used by every release, and one that was taken away by none.
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { refused } from '../buildToken';
import { db } from '../db/client';
import { IMAGE_REF_MAX, namedImage } from '../imageRef';
import { decrypt, encrypt } from '../secrets';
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

/** What a request can say of the login. A key file with its line breaks is a password too. */
export const loginFields = {
  username: z.string().min(1).max(256).regex(/^[^:\p{Cc}]+$/u, 'a registry user name has no colon and no control characters').optional(),
  token: z.string().min(1).max(4096, 'a registry password or token has at most 4096 characters').regex(/^[^\0]+$/, 'a registry password or token has no NUL').nullish(),
};
type ImageIn = { kind: 'image'; image: string; username?: string; token?: string | null };

/** A login that cannot be stored: the request is wrong, and `hint` says what to send. */
export class LoginRefused extends Error {
  constructor(message: string, public hint: string, public code: 'bad_source' | 'no_image_login' = 'bad_source') { super(message); }
}

/** The source an app `had`, whatever its image is by now, without the login. */
export function removeLogin(had: AppSource | undefined): AppSource {
  if (had?.kind !== 'image' || !had.token_enc) throw new LoginRefused('this app has no image login, so nothing was changed', 'Only an app that runs an image can have one: source.has_token says whether it does.', 'no_image_login');
  const { username: _user, token_enc: _password, ...image } = had;
  return image;
}

/**
 * An image as an app is to have it. A new password is sealed; without one the login the app `had` is kept for the same
 * repository, as `username` with nothing else is what a client that read the app sends back. `token: null` takes it away.
 */
export function sealLogin({ token, username, ...source }: ImageIn, had?: AppSource): AppSource {
  if (token === null) return source;
  const named = namedImage(source.image);
  // The build is sent the name written out, which can be longer than what was typed.
  const fits = <T extends AppSource>(sealed: T): T => {
    if (named && named.image.length > IMAGE_REF_MAX) throw new LoginRefused(`the image is ${named.image.length} characters written out as ${named.repository.split('/')[0]}/…, and at most ${IMAGE_REF_MAX} are taken`, 'Use a shorter tag, or remove the login.');
    return sealed;
  };
  if (token === undefined) {
    const kept = keepLogin(source, had), signsIn = kept.kind === 'image' && !!kept.token_enc;
    if (username === undefined || (signsIn && kept.username === username)) return signsIn ? fits(kept) : kept;
    throw new LoginRefused('source.username needs source.token, the password or access token that goes with it', 'A login is kept only for the repository and the user name it was given for.');
  }
  if (username === undefined) throw new LoginRefused('source.token needs source.username', 'Some registries take any user name with an access token; send the one they document.');
  if (!named) throw new LoginRefused(`"${source.image}" does not say for certain which repository it is in, so no login is stored for it`, 'Write the image out as registry/name:tag, in lower case.');
  return fits({ ...source, username, token_enc: encrypt(token) });
}

/** The source without the password: what a release and a deleted app keep. */
export function withoutPassword(source: AppSource): AppSource {
  if (source.kind !== 'image' || !source.token_enc) return source;
  const { token_enc: _password, ...rest } = source;
  return rest;
}

/** Why an image cannot be pulled any more, in the words the owner reads. The host passes them on (host-agent registry_login.go). */
export const loginGone = (repository: string): string => `the login for ${repository} was removed from the app`;
/** How the command line gives an app's image its login. */
export const LOGIN_COMMAND = 'set PT_APP_IMAGE_TOKEN to its password and run pt app deploy ID --image IMAGE --image-user NAME';
export const LOGIN_HINT = `Save a login for the image in the app's settings, then deploy again. Or ${LOGIN_COMMAND}.`;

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
