// The login of an app's image, for a registry that gives it only to who signs in.
//
// It belongs to the app and to one repository. A release says with `username` that its image
// needs one, and never has the password: it is asked for when the image is pulled, so a new
// password is used by every release, and one that was taken away by none.
import { namedImage } from '../imageRef';
import type { AppSource } from './schema';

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
