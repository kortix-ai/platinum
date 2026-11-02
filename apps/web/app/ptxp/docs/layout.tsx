import type { Metadata } from 'next';

// PTXP docs: private (proxy.ts gates every /ptxp path), never indexed.
export const metadata: Metadata = {
  title: 'PTXP docs',
  description: 'PTXP, the Platinum Experience: private beta docs.',
  robots: { index: false, follow: false },
};

export default function PtxpDocsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
