// /brand/explorations/cold-chrome — direction board: Platinum as the precious
// metal itself. Brushed and liquid chrome drawn procedurally, Geist type,
// electric cobalt with two rare accents. An exploration, not the system.

import type { Metadata } from 'next';
import Board from './board';

export const metadata: Metadata = {
  title: 'Cold Chrome — exploration',
  description: 'Brand exploration: Platinum as the precious metal itself.',
  robots: { index: false },
};

export default function ColdChromePage() {
  return <Board />;
}
