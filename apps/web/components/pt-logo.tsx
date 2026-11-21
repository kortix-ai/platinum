// THE Platinum logo used across the landing, docs, dashboard, admin, cli-auth and
// legal pages. It is the lockup from components/brand.tsx (square + PLATINUM in
// JetBrains Mono 12px, 0.22em); edit it there.

import { PtLockup } from './brand';

export default function PtLogo({ suffix }: { suffix?: string }) {
  return <PtLockup suffix={suffix} />;
}
