import type { MetadataRoute } from 'next';

// PWA manifest — makes the Tabs workspace installable + standalone (own window, no
// browser chrome). iOS uses the current URL + apple-touch-icon (see app/tabs); Android/
// desktop use start_url + these icons.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Platinum Tabs',
    short_name: 'Tabs',
    description: 'Terminals + live previews for a Platinum sandbox.',
    start_url: '/dashboard',
    display: 'standalone',
    orientation: 'any',
    background_color: '#0a0a0c',
    theme_color: '#0a0a0c',
    icons: [
      // The square (/design-system). The app icon is the only icon; never the retired terminal glyph.
      { src: '/brand/platinum-app-icon-dark.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/brand/platinum-app-icon-dark-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/brand/platinum-app-icon-dark-1024.png', sizes: '1024x1024', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
