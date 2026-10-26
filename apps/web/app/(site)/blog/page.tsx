// /blog — the log, concept v5: a full page (no side pane) in the
// locked brand system. Long-form articles first, the changelog beneath.

import type { Metadata } from 'next';
import LogChrome from './chrome';
import LogIndex from './log-index';
import './blog.css';

export const metadata: Metadata = {
  title: 'How Platinum works',
  description: 'How Platinum works under the hood: sandboxes, volumes, inference, egress and pricing.',
  alternates: { canonical: '/blog' },
};

export default function LogConcept() {
  return (
    <LogChrome>
      <LogIndex />
    </LogChrome>
  );
}
