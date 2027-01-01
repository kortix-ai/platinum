export const dynamic = 'force-static';

const ROBOTS = `User-agent: *
Allow: /
Disallow: /dashboard
Disallow: /admin
Disallow: /_admin
Disallow: /cli-auth
Content-Signal: ai-train=yes, search=yes, ai-input=yes

Sitemap: https://www.platinum.dev/sitemap.xml
`;

export function GET() {
  return new Response(ROBOTS, {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
