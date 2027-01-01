// A TCP/HTTP port taken from a URL path segment: digits only, 1..65535, or null.
// parseInt alone accepts "80abc", turns "abc" into NaN (which reached a SQL
// `::int` cast as the string "NaN" and 500'd) and lets 0, -1 and 99999 through
// as if they were ports.
export function parsePortParam(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : null;
}
