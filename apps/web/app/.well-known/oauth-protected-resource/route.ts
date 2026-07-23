import { API_ORIGIN } from '@/lib/site';

export const dynamic = 'force-static';

export function GET() {
  // RFC 9728 metadata belongs to the protected resource's origin. Platinum's
  // OAuth resource is api.platinum.dev, not the public marketing site, so keep
  // the convenience well-known path here without publishing a mismatched
  // resource identifier on www.
  return Response.redirect(`${API_ORIGIN}/.well-known/oauth-protected-resource`, 307);
}
