import type { Metadata, Viewport } from 'next';

// PWA polish for the Tabs workspace: installable + standalone on iOS (add-to-home-screen
// runs it chrome-less), correct dark status bar, notch-safe, and the layout tracks the
// soft keyboard instead of hiding under it.
export const metadata: Metadata = {
  title: { absolute: 'Platinum Tabs' },
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    title: 'Tabs',
    statusBarStyle: 'black-translucent',
  },
};

export const viewport: Viewport = {
  themeColor: '#0a0a0c',
  colorScheme: 'dark',
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,        // the terminal manages its own zoom; stop pinch-zoom jank
  viewportFit: 'cover',       // draw under the notch / home indicator
  interactiveWidget: 'resizes-content', // soft keyboard resizes the viewport (see visualViewport)
};

export default function TabsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
