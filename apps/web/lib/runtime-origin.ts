// NEXT_PUBLIC_API_ORIGIN is inlined by Next.js at build time. Vercel gives
// main, staging, and prod different values, so WebSockets follow the same API
// lane as the HTTP rewrites in next.config.ts.
export function browserWebSocketOrigin(apiUrl?: string | null): string {
  if (apiUrl) {
    const url = new URL(apiUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid sandbox API origin');
    return url.origin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
  }
  if (typeof window === 'undefined') return '';
  const configured = process.env.NEXT_PUBLIC_API_ORIGIN;
  if (configured) return configured.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:').replace(/\/+$/, '');

  const host = window.location.hostname;
  if (host === 'platinum.dev' || host === 'www.platinum.dev') return 'wss://api.platinum.dev';
  return window.location.origin.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
}
