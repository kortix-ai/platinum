export function signupContext(url: string, referrer: string) {
  const params = new URL(url).searchParams;
  const context: Record<string, string> = {};
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const value = params.get(key);
    if (value) context[key] = value.slice(0, 200);
  }
  try {
    const u = new URL(referrer);
    if (['http:', 'https:'].includes(u.protocol) && u.hostname !== 'platinum.dev' && !u.hostname.endsWith('.platinum.dev')) context.referrer_host = u.hostname;
  } catch {}
  return context;
}
