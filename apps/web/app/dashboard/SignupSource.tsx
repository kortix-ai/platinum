'use client';
import { Button } from '@/components/ui/button';
import { Field, Input, NativeSelect } from '@/components/ui/field';
import { useEffect, useRef, useState } from 'react';
const sources = ['ChatGPT', 'Claude', 'Perplexity', 'Google search', 'Gemini or Google AI', 'GitHub', "LangChain or another framework's docs", 'MCP Registry or a directory', 'X (Twitter)', 'Hacker News', 'Reddit', 'YouTube', 'A friend or colleague', 'Kortix', 'Other'];
export function SignupSource({ api }: { api: string }) {
  const claimed = useRef(false);
  const [pending, setPending] = useState(false);
  const [source, setSource] = useState('');
  const [other, setOther] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { if (claimed.current) return; claimed.current = true; fetch(api + '/v1/signup-source/presentation', { method: 'POST', credentials: 'include' }).then(r => r.ok ? r.json() : null).then(b => setPending(b?.pending === true)).catch(() => {}); }, [api]);
  async function answer(skip: boolean) {
    setPending(false);
    try {
      const r = await fetch(api + '/v1/signup-source', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ heard_from: skip ? null : source, ...(source === 'Other' && !skip ? { heard_from_other: other } : {}) }) });
      if (!r.ok && r.status !== 409) throw new Error();
    } catch { setError('Your answer could not be saved. You can continue using Platinum.'); }
  }
  if (!pending) return error ? <p role="status">{error}</p> : null;
  return <section className="p-4 border-b border-zinc-800" aria-label="Signup source">
    <Field label="Where did you hear about Platinum?" optional>
      <NativeSelect value={source} onChange={e => setSource(e.target.value)}><option value="">Select a source</option>{sources.map(s => <option key={s}>{s}</option>)}</NativeSelect>
    </Field>
    {source === 'Other' && <Field label="Other source"><Input maxLength={100} value={other} onChange={e => setOther(e.target.value)} /></Field>}
    <div className="flex gap-2 mt-3"><Button variant="accent" disabled={!source} onClick={() => void answer(false)}>Save</Button>
    <Button onClick={() => void answer(true)}>Skip</Button></div>
  </section>;
}
