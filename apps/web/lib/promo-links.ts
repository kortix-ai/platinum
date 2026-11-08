// Printed short links. Each path is a QR code on paper (Field Kit 01), so it can
// never change once printed: the roll-up's QR reads HTTPS://PLATINUM.DEV/G4J42,
// the flyer's HTTPS://PLATINUM.DEV/0X4E. (Uppercase in the QR keeps it in the
// smaller alphanumeric mode; the host is case-insensitive, the path is not.)
//
// A visit lands on /dashboard?promo=<code>. Signed out, the Login screen opens
// Sign up and says the code is saved; signed in, the dashboard redeems it once
// (POST /v1/billing/promotions/redeem). The code is a separate string from the
// path because a custom promotion code must be 6-48 characters
// (apps/api/src/promotions.ts CUSTOM_CODE_RE) and the printed paths are 4-5.
//
// The codes are campaigns in Admin -> Promotions. Until one exists the redeem
// answers "invalid or unavailable" and nothing else breaks.
export const PRINT_PROMO_LINKS = [
  { path: 'G4J42', code: 'PT-G4J42', medium: 'roll-up' },
  { path: '0X4E', code: 'PT-0X4E', medium: 'flyer' },
] as const;

export type PromoRedirect = { source: string; destination: string; permanent: false };

// Temporary (307), never permanent: phones cache a 308 for good, and the paper
// cannot be reprinted if the destination ever has to move.
export function promoLinkRedirects(): PromoRedirect[] {
  return PRINT_PROMO_LINKS.flatMap(({ path, code }) =>
    [...new Set([path, path.toLowerCase()])].map((p) => ({
      source: `/${p}`,
      destination: `/dashboard?promo=${code}`,
      permanent: false as const,
    })),
  );
}
