// /demo: a component specimen page. Every state of a primitive, in the dark ramp and the light ramp side by side,
// so a change to a component is checked against all of its states at once. Not linked from anywhere, not indexed.
//
// Alert (components/ui/feedback.tsx): four variants (default = the violet accent, success = green,
// warning = orange, destructive = red) × the shapes it takes: title and body, body only, title only, with actions,
// with a custom media slot.

import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Alert, type AlertVariant } from '@/components/ui/feedback';
import { Button, Loader } from '@/components/ui/button';
import '@/components/ui/ui.css';
import './demo.css';

export const metadata: Metadata = {
  title: 'Component demo',
  robots: { index: false, follow: false },
};

const VARIANTS: Array<{ v: AlertVariant; name: string; title: string; body: ReactNode }> = [
  { v: 'default', name: 'Default', title: 'Sandboxes now boot in 400 ms',
    body: <>New sandboxes start from a warm snapshot. <a href="/docs">Read the docs</a>.</> },
  { v: 'success', name: 'Success', title: 'Payment received',
    body: <>$50.00 was added to your balance. Your invoice is on its way.</> },
  { v: 'warning', name: 'Warning', title: 'Credits running low',
    body: <>Your balance covers about 2 more days at the current rate.</> },
  { v: 'destructive', name: 'Destructive', title: 'Card declined',
    body: <>The last top-up failed. Sandboxes keep running until the balance reaches <code>$0</code>.</> },
];

function Column({ theme }: { theme: 'dark' | 'light' }) {
  return (
    <section className={'demo-col' + (theme === 'light' ? ' pt-light' : '')} aria-label={`${theme} theme`}>
      <h2 className="demo-theme">{theme === 'dark' ? 'Dark' : 'Light'}</h2>
      {VARIANTS.map(({ v, name, title, body }) => (
        <div key={v} className="demo-group">
          <h3 className="demo-label">{name} <code>variant=&quot;{v}&quot;</code></h3>
          <Alert variant={v} title={title}>{body}</Alert>
          <Alert variant={v}>{body}</Alert>
          <Alert variant={v} title={title} />
          <Alert variant={v} title={title}
            actions={<Button variant={v === 'destructive' ? 'danger' : 'secondary'} size="sm">
              {v === 'destructive' ? 'Update card' : v === 'warning' ? 'Add credits' : 'View'}
            </Button>}>
            {body}
          </Alert>
          <Alert variant={v} title="Working on it" media={<Loader size="sm" label="Loading" />}>
            The glyph is replaced while something is in progress.
          </Alert>
        </div>
      ))}
    </section>
  );
}

export default function DemoPage() {
  return (
    <main className="demo">
      <header className="demo-head">
        <h1>Alert</h1>
        <p>Four variants: default (accent), success (green), warning (orange), destructive (red). The tone is a 15% fill
          and the solid glyph; the title and body stay ink. Each shown with title and body, body only, title only,
          actions, and a custom media slot.</p>
      </header>
      <div className="demo-cols">
        <Column theme="dark" />
        <Column theme="light" />
      </div>
    </main>
  );
}
