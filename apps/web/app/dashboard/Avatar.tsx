'use client';

// Shared user avatar.
//
// Renders the user's picture — a Google-OAuth `image` URL, or an uploaded
// data: URL (see PATCH /v1/auth/profile) — as a square tile, and falls back to
// a neutral head-and-shoulders silhouette "mugshot" placeholder when there's no
// image (or it fails to load). Authored once here so BOTH consumers share one
// look: the typed OrganizationTab uses <Avatar/> directly, and the legacy
// createElement dashboard (page.tsx) renders it via h(Avatar, …).
//
// Square (not round) on purpose — the dashboard is a sharp-edged, industrial
// theme (square brand mark, hairline `frame` borders), and a square crop reads
// like an actual mugshot frame.

import React, { useEffect, useState } from 'react';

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
        <PlaceholderHead size={size} />
      )}
    </span>
  );
}

// Neutral "mugshot" placeholder: a head + shoulders silhouette on a flat tile.
// Scales with the avatar; muted zinc tones so it sits quietly in the sidebar
// and in member rows without competing with real photos.
function PlaceholderHead({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-hidden="true"
      style={{ display: 'block' }}
    >
      <rect width="32" height="32" fill="#e4e4e7" />
      <circle cx="16" cy="12.5" r="6" fill="#52525b" />
      <path d="M4.5 30c0-6.4 5.15-10.5 11.5-10.5S27.5 23.6 27.5 30Z" fill="#52525b" />
    </svg>
  );
}
