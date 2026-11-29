'use client';

// The foot of the docs sidebar (and of the phone's menu drawer): on the left the theme switch, the site footer's own
// (app/_site/footer-bits.tsx ThemeSwitch: two icon buttons as a radio group, the current one filled); on the right
// Platinum's X account. The choice is the site-wide pt-theme preference, kept by the docs RootProvider
// (next-themes, storageKey pt-theme).

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Moon, Sun, XLogo } from '@phosphor-icons/react';

export function DocsThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const current = mounted ? resolvedTheme : undefined;
  return (
    <div className="pt-theme-row">
      <div className="pt-theme-seg" role="radiogroup" aria-label="Theme">
        {(
          [
            ['light', 'Light', Sun],
            ['dark', 'Dark', Moon],
          ] as const
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={current === key}
            aria-label={label}
            title={label}
            onClick={() => setTheme(key)}
          >
            <Icon size={16} weight={current === key ? 'fill' : 'regular'} aria-hidden />
          </button>
        ))}
      </div>
      <a className="pt-foot-x" href="https://x.com/platinumdotdev" target="_blank" rel="noreferrer" aria-label="Platinum on X" title="Platinum on X">
        <XLogo size={16} aria-hidden />
      </a>
    </div>
  );
}
