import type { Metadata, Viewport } from 'next';

// /ptxp/app is its own product surface: its own title, its own chrome, notch-safe.
export const metadata: Metadata = {
  title: 'PTXP',
  description: 'The Platinum Experience: your boxes, your home as a desktop, a terminal on any box, its ports, and what you measured.',
  robots: { index: false },
};

export const viewport: Viewport = {
  themeColor: [{ media: '(prefers-color-scheme: light)', color: '#ffffff' }, { media: '(prefers-color-scheme: dark)', color: '#0a0a0c' }],
  colorScheme: 'dark light',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function PtxpAppLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
