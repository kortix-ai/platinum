// /demo: the component specimen page. Every component in each of its states, in the dark ramp and the light ramp side by side,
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
import { Specimens, ThemeColumn } from './specimens';
import { Toaster } from '@/components/ui/toast';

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
    <ThemeColumn theme={theme}>
      <h2 className="demo-theme">{theme === 'dark' ? 'Dark' : 'Light'}</h2>
      <Specimens id={theme} />
      <h3 className="demo-label">Alert <code>variant · title · actions · media</code></h3>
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
    </ThemeColumn>
  );
}

export default function DemoPage() {
  return (
    <main className="demo">
      <header className="demo-head">
        <h1>Components</h1>
        <p>Every component in components/ui, in each of its states, in the dark and the light theme side by side.</p>
      </header>
      <div className="demo-cols">
        <Column theme="dark" />
        <Column theme="light" />
      </div>
      <Toaster />
    </main>
  );
}
