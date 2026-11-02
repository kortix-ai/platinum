'use client';

// Admin is a client-side SPA behind Google OAuth. Optional terminal and chart
// dependencies are split again inside admin-app.

import dynamic from 'next/dynamic';

const AdminApp = dynamic(() => import('./admin-app'), { ssr: false });

export default function Page() {
  return <AdminApp />;
}
