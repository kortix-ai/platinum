// Today only, before the event: the two printed links play a joke. It ends by
// itself at this instant, so a slow or red release can never leave it up for
// the people who scan them for real. Delete this file after that.
const ENDS_AT = Date.parse('2026-11-07T00:00:00Z');
const PRINTED_LINKS = /^\/(G4J42|0X4E)$/i;

export const RICKROLL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

export function isRickrolled(pathname: string, now = Date.now()): boolean {
  return now < ENDS_AT && PRINTED_LINKS.test(pathname);
}
