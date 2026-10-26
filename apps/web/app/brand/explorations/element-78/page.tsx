// /brand/explorations/element-78 — direction board: Platinum as a specimen
// of its metal. Exploration only; nothing here is live brand.

import type { Metadata } from 'next';
import Board from './board';

export const metadata: Metadata = {
  title: 'Element 78 — exploration',
  description: 'Brand exploration: Platinum as a specimen of its metal.',
  robots: { index: false },
};

export default function Element78Page() {
  return <Board />;
}
