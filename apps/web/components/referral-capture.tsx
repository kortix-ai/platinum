'use client';
// Counts a referral link landing and keeps its code for the sign-up body, once
// per page load (lib/referral.ts captureReferralLanding). Renders nothing, and
// does nothing unless the proxy just left a pt_ref_hit cookie.
import { useEffect } from 'react';
import { captureReferralLanding } from '@/lib/referral';

export default function ReferralCapture() {
  useEffect(() => {
    let storage: Storage | null = null;
    try { storage = window.localStorage; } catch { /* blocked */ }
    captureReferralLanding({ document, localStorage: storage, fetch: (u, i) => window.fetch(u, i), location: window.location });
  }, []);
  return null;
}
