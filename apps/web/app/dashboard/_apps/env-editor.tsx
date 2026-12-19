'use client';

// Variables as rows: a name, a value, whether it is secret. A stored secret shows as dots and stays as it is until
// someone replaces or removes it. A .env file can be pasted into any name field, or into the box behind "Paste .env".

import { useRef, useState, type ClipboardEvent } from 'react';
import { ClipboardText, Lock, LockOpen, Trash } from '@phosphor-icons/react';
import { AddIcon } from '@/components/add-icon';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/field';
import { envPairsFrom, parseDotenv } from '@/lib/dotenv';
import { addPairs, looksSecret, type EnvRow } from '@/lib/apps';

export function EnvEditor({ rows, onChange, runtime, label }: { rows: EnvRow[]; onChange: (rows: EnvRow[]) => void; runtime: boolean; label: string }) {
  const [paste, setPaste] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const set = (i: number, patch: Partial<EnvRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const focusRow = (i: number) => requestAnimationFrame(() => (list.current?.querySelectorAll('[data-env-key]')[i] as HTMLElement | undefined)?.focus());
  const spread = (i: number, pairs: Array<{ key: string; value: string }>) => onChange(addPairs(rows.filter((_, k) => k !== i || rows[i].sealed), pairs, runtime));
  const onPaste = (i: number, field: 'key' | 'value') => (e: ClipboardEvent<HTMLInputElement>) => {
    const pairs = envPairsFrom(e.clipboardData.getData('text'), field);
    if (pairs) { e.preventDefault(); if (field === 'key' && !rows[i].value) spread(i, pairs); else onChange(addPairs(rows, pairs, runtime)); }
  };
  // KEY=value typed into the name splits when the field is left; a name that reads like a credential starts secret.
  const settle = (i: number) => {
    const pairs = envPairsFrom(rows[i].key, 'key');
    if (pairs) spread(i, pairs); else if (runtime && !rows[i].secret && !rows[i].value && looksSecret(rows[i].key) && !rows[i].sealed) set(i, { secret: true });
  };
  const found = paste ? parseDotenv(paste) : null;
  return (
    <div className="ap-env" ref={list} role="group" aria-label={label}>
      {rows.map((r, i) => {
        const name = r.key || `variable ${i + 1}`;
        return (
          <div key={i} className="ap-env-row">
            <Input data-env-key="" aria-label="Name" value={r.key} readOnly={r.sealed} placeholder="NAME" spellCheck={false} autoComplete="off" className="ap-env-k"
              onChange={(e) => set(i, { key: e.target.value.trimStart() })} onPaste={onPaste(i, 'key')} onBlur={() => settle(i)} />
            {r.sealed
              ? <div className="ap-env-v ap-env-sealed"><span aria-label="Stored secret">••••••••••</span><Button variant="ghost" size="sm" aria-label={`Replace ${name}`} onClick={() => { set(i, { sealed: false, value: '' }); requestAnimationFrame(() => (list.current?.querySelectorAll('.ap-env-row')[i]?.querySelector('[data-env-val]') as HTMLElement | null)?.focus()); }}>Replace</Button></div>
              : <Input data-env-val="" aria-label={`Value of ${name}`} value={r.value} placeholder="value" spellCheck={false} autoComplete="off" className="ap-env-v" type={r.secret ? 'password' : 'text'}
                onChange={(e) => set(i, { value: e.target.value })} onPaste={onPaste(i, 'value')} />}
            <span className="ap-env-act">
              {runtime && <Button variant="ghost" icon aria-pressed={r.secret} disabled={r.sealed} aria-label={`Keep ${name} secret`} title={r.secret ? 'Secret: never shown again once saved' : 'Plain: anyone in this organization can read it'} onClick={() => set(i, { secret: !r.secret })}>{r.secret ? <Lock aria-hidden /> : <LockOpen aria-hidden />}</Button>}
              <Button variant="ghost" icon aria-label={`Remove ${name}`} onClick={() => onChange(rows.filter((_, k) => k !== i))}><Trash aria-hidden /></Button>
            </span>
          </div>
        );
      })}
      {paste != null && (
        <div className="ap-env-paste">
          <Textarea aria-label="Paste .env" autoFocus rows={6} value={paste} spellCheck={false} placeholder={'API_URL=https://api.example.com\nAPI_KEY="…"'} onChange={(e) => setPaste(e.target.value)} />
          <div className="flex items-center gap-2">
            <Button size="sm" disabled={!found} onClick={() => { onChange(addPairs(rows, found!, runtime)); setPaste(null); }}>{found ? `Add ${found.length} variable${found.length === 1 ? '' : 's'}` : 'Add variables'}</Button>
            <Button size="sm" variant="ghost" onClick={() => setPaste(null)}>Cancel</Button>
            {paste.trim() && !found && <span className="ap-danger text-[12px]" role="status">Write one NAME=value per line.</span>}
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => { onChange([...rows, { key: '', value: '', secret: false }]); focusRow(rows.length); }}><AddIcon />Add variable</Button>
        {paste == null && <Button size="sm" variant="ghost" onClick={() => setPaste('')}><ClipboardText aria-hidden />Paste .env</Button>}
      </div>
    </div>
  );
}
