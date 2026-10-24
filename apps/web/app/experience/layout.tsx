import type { Metadata, Viewport } from 'next';

// /experience is its own product surface: its own title, dark chrome, notch-safe.
export const metadata: Metadata = {
  title: 'Platinum Experience',
  description: 'Your boxes, your home as a desktop, and a terminal on any box.',
  robots: { index: false },
};

export const viewport: Viewport = {
  themeColor: '#0a0a0c',
  colorScheme: 'dark',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function ExperienceLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
