import { ImageResponse } from 'next/og';

// iOS home-screen icon for the installed Tabs PWA (Next auto-links it on /tabs routes).
export const size = { width: 180, height: 180 };
export const contentType = 'image/png';

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', background: '#0a0a0c', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <svg width="112" height="112" viewBox="0 0 512 512" fill="none" stroke="#e4e4e7" strokeWidth={34} strokeLinecap="round" strokeLinejoin="round">
          <path d="M156 180 L232 256 L156 332" />
          <path d="M268 340 L360 340" />
        </svg>
      </div>
    ),
    size,
  );
}
