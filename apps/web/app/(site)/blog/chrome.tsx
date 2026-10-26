'use client';

// The log wears the homepage's own chrome: the same sticky header (product
// tabs and panel, translucent bar, Sign in / Start building), the same link
// footer and the PLATINUM reveal. Only the content between them is the log's.

import { useRef } from 'react';
import SiteHeader from '../_parts/site-header';
import SiteFooter from '../_parts/site-footer';
import { ContactDialog } from '../_parts/contact';
import RevealFooter from '../../brand/_kit/reveal-footer';
import '../../_landing/landing.css';
import '../site.css';
import '../full.css';

export const LIGHTS = { Sandboxes: '#8b7bff', Volumes: '#3d6bff', Inference: '#4dff9a' } as const;

export default function LogChrome({ children }: { children: React.ReactNode }) {
  const none = useRef<HTMLElement | null>(null);
  return (
    <div className="landing-root pt-site fl">
      <div className="reveal-page">
        <SiteHeader scrollRoot={none} full />
        <div className="bb lg">{children}</div>
        <SiteFooter />
      </div>
      <RevealFooter base={false} />
      <ContactDialog />
    </div>
  );
}
