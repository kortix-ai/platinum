// A local page that renders a Turnstile widget with one of Cloudflare's published test sitekeys.
// Test sitekeys work on any hostname, localhost included, and never judge the visitor.
import { createServer, type Server } from 'node:http';

export const TEST_SITEKEYS = {
  pass: '1x00000000000000000000AA',        // visible, always passes
  block: '2x00000000000000000000AB',       // visible, always blocks
  interactive: '3x00000000000000000000FF', // visible, forces an interactive challenge (a click)
} as const;

export function page(sitekey: string): string {
  return `<!doctype html><html><head><title>turnstile test</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script></head>
<body style="margin:0;padding:40px;font-family:sans-serif">
<h1>Turnstile test</h1><p>filler text so the widget is not at the origin</p>
<form id="f"><div class="cf-turnstile" data-sitekey="${sitekey}" data-callback="onTs"></div></form>
<pre id="out"></pre>
<script>window.onTs = (t) => { document.getElementById('out').textContent = 'TOKEN ' + t; };</script>
</body></html>`;
}

export async function serve(port = 0): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const key = (TEST_SITEKEYS as Record<string, string>)[u.searchParams.get('k') ?? 'interactive'] ?? TEST_SITEKEYS.interactive;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page(key));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const a = server.address();
  return { server, base: `http://localhost:${typeof a === 'object' && a ? a.port : port}` };
}
