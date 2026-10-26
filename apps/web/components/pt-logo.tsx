// THE Platinum logo: the face-centred square and PLATINUM, from the brand kit
// (app/brand/_kit/mark.tsx), so every surface — docs, dashboard, admin,
// cli-auth, legal — shows the same logo as the site. It follows the Tweaks
// choice (html[data-tw-*]) like every unpinned <Wordmark>. Everything draws in
// `currentColor`, so the logo matches its text in every theme.

import { Wordmark } from '@/app/brand/_kit/mark';

export default function PtLogo({ suffix }: { suffix?: string }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
      <Wordmark size={10} />
      {suffix && (
        <span style={{ fontFamily: "var(--font-jetbrains), var(--font-mono), 'JetBrains Mono', ui-monospace, monospace", fontSize: 11, letterSpacing: '0.18em', lineHeight: 1, opacity: 0.7, whiteSpace: 'nowrap' }}>
          {suffix}
        </span>
      )}
    </span>
  );
}
