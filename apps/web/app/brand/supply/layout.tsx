import type { Metadata } from 'next';
import SupplyShell from './store';

export const metadata: Metadata = {
  title: { default: 'Supply', template: '%s — Platinum Supply' },
  description: 'PLATINUM Supply: garments, posters and objects drawn from the Platinum compute unit, the Platinum Dev grid and the agent cloud.',
  robots: { index: false },
};

export default function SupplyLayout({ children }: { children: React.ReactNode }) {
  return <SupplyShell>{children}</SupplyShell>;
}
