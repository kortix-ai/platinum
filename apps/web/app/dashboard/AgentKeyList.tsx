'use client';
// One provider's keys in a profile, in the order they are used: when the account
// of one runs out of credit, requests move to the next. Shown under the provider
// row once there are two.
import React from 'react';
import { ArrowDown, ArrowUp, X } from '@phosphor-icons/react';
import { Button, Status, Tooltip } from '@/components/ui';

export type ProfileKey = { secret_id: string; secret_name: string | null; active: boolean; exhausted_until: string | null };

function Act({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <Tooltip content={label}>
      <Button variant="ghost" size="sm" icon aria-label={label} onClick={onClick} disabled={disabled}>{children}</Button>
    </Tooltip>
  );
}

/** `onChange` gets the whole new order. Keys whose secret was deleted are not sent back: the API refuses them. */
export function AgentKeyList({ keys, canManage, onChange }: {
  keys: ProfileKey[]; canManage: boolean; onChange: (secretIds: string[]) => void;
}) {
  const live = keys.filter(k => k.secret_name);
  const ids = live.map(k => k.secret_id);
  const swap = (i: number, j: number) => {
    const next = [...ids];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  return (
    <ol className="pb-2">
      {live.map((k, i) => (
        <li key={k.secret_id} className="flex items-center gap-3 pl-11 pr-4 py-1">
          <span className="w-4 text-right text-[12px] text-zinc-500 tabular-nums">{i + 1}</span>
          <span className="text-[12px] text-zinc-300 font-mono truncate">{k.secret_name}</span>
          {k.active && <Status tone="ok">in use</Status>}
          {k.exhausted_until && <Status tone="warn">out of credit</Status>}
          {canManage && (
            <span className="ml-auto flex items-center">
              <Act label={`Move ${k.secret_name} up`} disabled={i === 0} onClick={() => swap(i, i - 1)}><ArrowUp size={14} /></Act>
              <Act label={`Move ${k.secret_name} down`} disabled={i === live.length - 1} onClick={() => swap(i, i + 1)}><ArrowDown size={14} /></Act>
              <Act label={`Remove ${k.secret_name}`} onClick={() => onChange(ids.filter(id => id !== k.secret_id))}><X size={14} /></Act>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
