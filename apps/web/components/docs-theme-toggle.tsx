'use client';

// The docs theme control, the same one as the site footer (app/_site/footer-bits.tsx ThemeSwitch): a "Theme" label
// and two icon buttons as a radio group, the current one filled. It sits at the foot of the sidebar (and of the
// phone's menu drawer). The choice is the site-wide pt-theme preference, kept by the docs RootProvider
// (next-themes, storageKey pt-theme).

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Moon, Sun } from '@phosphor-icons/react';

export function DocsThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const current = mounted ? resolvedTheme : undefined;
  return (
    <div className="pt-theme-row">
      <span id="pt-theme-label">Theme</span>
      <div className="pt-theme-seg" role="radiogroup" aria-labelledby="pt-theme-label">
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
    </div>
  );
}
