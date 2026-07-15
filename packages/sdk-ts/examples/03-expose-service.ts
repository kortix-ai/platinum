// Serve HTTP from inside a sandbox and reach it from the outside.
// The expose happens in the create call itself, so spawn → public URL is one round-trip.
//
// Two guest facts this example depends on (both true for the default pt-base image):
//   1. Processes left running when an exec call returns are reaped — daemonize
//      with `setsid` (and detach stdio) if a server must outlive the exec.
//   2. `nc` is a portable fallback when a template lacks an HTTP server.
//
//   PT_API_URL=… PT_TOKEN=… bun examples/03-expose-service.ts

import { Platinum } from '../src/index';

const dn = new Platinum({ token: process.env.PT_TOKEN!, url: process.env.PT_API_URL });

const sbx = await dn.sandboxes.create(
  { template: 'pt-base', expose: [{ port: 8000, public: true }] },
  { waitForRunning: true },
);
const url = sbx.exposedUrl(8000)!;
console.log('created', sbx.id, '→', url);

try {
  const BODY = 'hello from a microVM\n';
  const server =
    `setsid sh -c 'while true; do printf "HTTP/1.1 200 OK\\r\\nContent-Length: ${BODY.length}\\r\\nConnection: close\\r\\n\\r\\n${BODY.trim()}\\n" | nc -l -p 8000; done' >/dev/null 2>&1 < /dev/null &
     sleep 1; echo server up`;
  console.log((await sbx.sh(server)).stdout.trim());

  // Brief retry: the very first connection can race the listener coming up.
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      console.log('GET', res.status, '→', (await res.text()).trim());
      break;
    } catch (e) {
      if (attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
} finally {
  await sbx.delete();
  console.log('deleted');
}
