// /brand/explorations/phosphor/blog — the Phosphor log index.

import type { Metadata } from 'next';
import Log from './log';

export const metadata: Metadata = {
  title: 'Phosphor log — exploration',
  robots: { index: false },
};

export default function Page() {
  return <Log />;
}
