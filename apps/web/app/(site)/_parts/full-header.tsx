'use client';

// The full-page variant's sticky header: the same SiteHeader (products
// mega-menu, product tabs, links), with the window as its scroll root.

import { useRef } from 'react';
import SiteHeader from './site-header';

export default function FullHeader() {
  const none = useRef<HTMLElement | null>(null);
  return <SiteHeader scrollRoot={none} home full />;
}
