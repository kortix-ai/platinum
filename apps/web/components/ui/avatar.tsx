'use client';

// Square avatars: a square crop, or a square initials tile when there is no picture or it fails to load.

import { useState } from 'react';
import { cx } from './cx';

export type AvatarSize = 24 | 32 | 40 | 56;

/** "Ada Lovelace" -> "AL", "marta@kortix.ai" -> "MA", "" -> "?" */
export function initials(name?: string | null) {
  const clean = (name ?? '').trim().replace(/@.*$/, '');
  if (!clean) return '?';
  const words = clean.split(/[\s._-]+/).filter(Boolean);
  const two = words.length > 1 ? words[0][0] + words[words.length - 1][0] : clean.slice(0, 2);
  return two.toUpperCase();
}

export function Avatar({ name, src, size = 32, className }: { name: string; src?: string | null; size?: AvatarSize; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const show = !!src && failed !== src;
  return (
    <span className={cx('ui-avatar', className)} role="img" aria-label={name} title={name}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}>
      {show
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={src!} alt="" width={size} height={size} referrerPolicy="no-referrer" onError={() => setFailed(src!)} />
        : <span aria-hidden>{initials(name)}</span>}
    </span>
  );
}

/** Overlapping avatars; past `max` the rest fold into a "+N" tile that names them. */
export function AvatarStack({ people, max = 4, size = 32 }: { people: Array<{ name: string; src?: string | null }>; max?: number; size?: AvatarSize }) {
  const shown = people.slice(0, max);
  const rest = people.slice(max);
  return (
    <span className="ui-avatar-stack" role="group" aria-label={`${people.length} members`}>
      {shown.map(p => <Avatar key={p.name} name={p.name} src={p.src} size={size} />)}
      {rest.length > 0 && (
        <span className="ui-avatar" data-more="" role="img" aria-label={`and ${rest.length} more: ${rest.map(p => p.name).join(', ')}`}
          style={{ width: size, height: size, fontSize: Math.round(size * 0.34) }}>
          <span aria-hidden>+{rest.length}</span>
        </span>
      )}
    </span>
  );
}
