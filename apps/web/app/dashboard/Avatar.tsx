'use client';

// Shared user avatar.
//
// Renders the user's picture — a Google-OAuth `image` URL, or an uploaded
// data: URL (see PATCH /v1/auth/profile) — as a square tile, and falls back to
// the person's initials on a chalk tile when there's no image (or it fails to
// load): a pastel fill, dark same-hue initials and a same-hue edge, all from a
// hash of the email (else the name), so a person always gets the same tile
// (lib/chalk-colors.ts). Authored once here so BOTH consumers share one
// look: the typed OrganizationTab uses <Avatar/> directly, and the legacy
// createElement dashboard (page.tsx) renders it via h(Avatar, …).
//
// Square (not round) on purpose — the dashboard is a sharp-edged, industrial
// theme (square brand mark, hairline `frame` borders), and a square crop reads
// like an actual mugshot frame.

import React, { useEffect, useState } from 'react';
import { chalkColors } from '@/lib/chalk-colors';

export type AvatarUser = {
  name?: string | null;
  email?: string | null;
  image?: string | null;
} | null | undefined;

export function Avatar({
  user,
  size = 28,
  className = '',
}: {
  user: AvatarUser;
  /** Pixel width/height of the square tile. */
  size?: number;
  /** Extra classes on the outer tile (e.g. `frame` for a hairline border). */
  className?: string;
}) {
  const src = user?.image || '';
  // Track load failures so a dead/blocked image URL degrades to the placeholder
  // instead of showing a broken-image glyph. Reset whenever `src` changes so a
  // fresh upload re-attempts even if a previous URL 404'd.
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [src]);

  const showImg = !!src && !failed;
  const label = user?.name || user?.email || 'user';

  return (
    <span
      className={'inline-block shrink-0 overflow-hidden bg-zinc-800 align-middle ' + className}
      style={{ width: size, height: size, lineHeight: 0 }}
      role="img"
      aria-label={label}
      title={label}
    >
      {showImg ? (
        <img
          src={src}
          alt={label}
          width={size}
          height={size}
          // Google's lh3.googleusercontent.com 403s some requests that carry a
          // cross-origin Referer; no-referrer is the safe default for avatars.
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          style={{ width: size, height: size, objectFit: 'cover', display: 'block' }}
        />
      ) : (
        <InitialsTile seed={user?.email || user?.name || ''} initials={initialsOf(user)} size={size} />
      )}
    </span>
  );
}

/** "Jay Suthar" → "JS", "jay" → "J", no name → the email's first letter, nothing → "?". */
export function initialsOf(user: AvatarUser): string {
  const name = (user?.name || '').trim();
  if (name) {
    const words = name.split(/\s+/).filter(w => /\p{L}|\p{N}/u.test(w));
    const first = [...(words[0] || '')][0] || '';
    const last = words.length > 1 ? [...words[words.length - 1]][0] || '' : '';
    if (first) return (first + last).toUpperCase();
  }
  const email = (user?.email || '').trim();
  return email ? [...email][0].toUpperCase() : '?';
}

// Initials on a chalk tile: pastel fill, dark ink of the same hue, a 1px same-hue edge drawn inside the square.
function InitialsTile({ seed, initials, size }: { seed: string; initials: string; size: number }) {
  const c = chalkColors(seed.trim().toLowerCase());
  const fontSize = initials.length > 1 ? 12.5 : 14;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" style={{ display: 'block' }}>
      <rect x="0.5" y="0.5" width="31" height="31" fill={c.background} stroke={c.border} strokeWidth="1" />
      <text x="16" y="16.5" textAnchor="middle" dominantBaseline="central" fill={c.foreground}
        fontFamily="var(--font-inter), ui-sans-serif, system-ui, sans-serif" fontSize={fontSize} fontWeight={600}
        letterSpacing="0.02em">
        {initials}
      </text>
    </svg>
  );
}
