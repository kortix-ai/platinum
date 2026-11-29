'use client';

// The docs theme control: two labelled halves, Light and Dark, the current one filled. It sits at the foot of the
// sidebar (and of the phone's menu drawer). The choice is the site-wide pt-theme preference, kept by the docs
// RootProvider (next-themes, storageKey pt-theme).

import { useEffect, useState } from 'react';
import { useTheme } from 'next-themes';
import { Moon, Sun } from '@phosphor-icons/react';

export function DocsThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const current = mounted ? resolvedTheme : undefined;
  return (
    <div className="pt-theme-seg" role="group" aria-label="Theme">
      {(
        [
          ['light', 'Light', Sun],
          ['dark', 'Dark', Moon],
        ] as const
      ).map(([key, label, Icon]) => (
        <button
          key={key}
          type="button"
          aria-pressed={current === key}
          data-on={current === key || undefined}
          onClick={() => setTheme(key)}
        >
          <Icon size={14} weight={current === key ? 'fill' : 'regular'} aria-hidden />
          {label}
        </button>
      ))}
    </div>
  );
}
