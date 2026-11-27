'use client';
import { useEffect, useState } from 'react';
export function AdminSignupSources({ token, apiJSON }: { token: string; apiJSON: (path: string, token: string) => Promise<unknown> }) {
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => { apiJSON('/internal/admin/signup-sources.json', token).then(v => { if (Array.isArray(v)) setRows(v); }).catch(() => {}); }, [token, apiJSON]);
  if (!rows) return null;
  return <section className="p-3"><h2>Signups by source</h2><table className="w-full text-sm"><thead><tr><th>Source type</th><th>Source</th><th>Last 7 days</th><th>Last 28 days</th></tr></thead><tbody>{rows.map((r, i) => <tr key={i}><td>{r.dimension}</td><td>{r.source ?? 'Not provided'}</td><td>{r.days_7}</td><td>{r.days_28}</td></tr>)}</tbody></table></section>;
}
