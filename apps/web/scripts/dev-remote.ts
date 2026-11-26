// `bun run dev:remote [dev|staging]`: the web app on http://localhost:3000 against a deployed API, with sign-in
// that works. The API sets its session cookie with Domain=.platinum.dev, which a browser on localhost drops, so a
// plain `NEXT_PUBLIC_API_ORIGIN=https://api-dev.platinum.dev bun run dev` signs in and lands back on the form.
// This starts a relay on 127.0.0.1:3112 that forwards every request to the lane's API unchanged and removes only
// the Domain attribute from Set-Cookie, then runs `next dev` with the relay as its API origin.
//
// Development is the default. Production is refused on purpose: AGENTS.md treats production access as
// read-only unless the user authorizes a mutation, and a dashboard session can mutate.
import { spawn } from 'node:child_process';

const LANES: Record<string, string> = {
  dev: 'https://api-dev.platinum.dev',
  staging: 'https://api-staging.platinum.dev',
};
const lane = process.argv[2] ?? 'dev';
const upstream = LANES[lane];
if (!upstream) {
  console.error(`dev:remote: unknown lane "${lane}". Use one of: ${Object.keys(LANES).join(', ')}.`);
  process.exit(2);
}
const port = Number(process.env.PT_RELAY_PORT ?? 3112);
const upstreamHost = new URL(upstream).host;

Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url);
    const headers = new Headers(req.headers);
    headers.set('host', upstreamHost);
    headers.delete('accept-encoding');
    const r = await fetch(upstream + url.pathname + url.search, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      redirect: 'manual',
    });
    const out = new Headers(r.headers);
    out.delete('content-encoding');
    out.delete('content-length');
    out.delete('set-cookie');
    for (const c of r.headers.getSetCookie()) out.append('set-cookie', c.replace(/;\s*Domain=[^;]*/i, ''));
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: out });
  },
});
console.log(`dev:remote: relay http://127.0.0.1:${port} -> ${upstream}`);

const next = spawn('bun', ['run', 'dev'], {
  stdio: 'inherit',
  env: { ...process.env, NEXT_PUBLIC_API_ORIGIN: `http://127.0.0.1:${port}` },
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => next.kill(sig));
next.on('exit', (code) => process.exit(code ?? 0));
