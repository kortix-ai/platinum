// Build the global pt-desktop template (computer/desktop.ts) on an environment, as a platform
// admin, through the templates route every other spec build uses:
//
//   PT_API_URL=https://api-dev.platinum.dev PT_ADMIN_TOKEN=... bun scripts/desktop-template.ts
//   bun scripts/desktop-template.ts --print        # the body only, for a review or a curl
//
// The token is read from the environment, never from argv. A ready pt-desktop row is adopted by
// the route (200, existing) rather than rebuilt; a changed recipe needs the old row deprecated
// first (DELETE /v1/templates/:id), since a global name holds one live build.
import { DESKTOP_TEMPLATE_BUILD } from '../src/computer/desktop';

if (process.argv.includes('--print')) {
  console.log(JSON.stringify(DESKTOP_TEMPLATE_BUILD, null, 2));
  process.exit(0);
}
const api = process.env.PT_API_URL;
const token = process.env.PT_ADMIN_TOKEN;
if (!api || !token) {
  console.error('set PT_API_URL and PT_ADMIN_TOKEN (an admin key), or pass --print');
  process.exit(2);
}
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const r = await fetch(`${api}/v1/templates/from-spec`, { method: 'POST', headers, body: JSON.stringify(DESKTOP_TEMPLATE_BUILD) });
const body = await r.json().catch(() => ({})) as { id?: string; state?: string; error?: string };
console.log(`[desktop-template] POST /v1/templates/from-spec: ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
if (r.status >= 300 || !body.id) process.exit(1);
const t0 = Date.now();
for (;;) {
  if (body.state === 'ready') break;
  await Bun.sleep(10_000);
  const g = await fetch(`${api}/v1/templates/${body.id}`, { headers });
  const t = await g.json() as { state?: string };
  console.log(`[desktop-template] ${body.id}: ${t.state} after ${Math.round((Date.now() - t0) / 1000)} s`);
  if (t.state === 'ready') break;
  if (t.state === 'failed' || Date.now() - t0 > 20 * 60_000) process.exit(1);
}
