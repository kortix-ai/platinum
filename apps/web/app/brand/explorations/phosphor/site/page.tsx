// /brand/explorations/phosphor/site — the Phosphor homepage mock.

import type { Metadata } from 'next';
import Home from './home';

export const metadata: Metadata = {
  title: 'Phosphor homepage — exploration',
  robots: { index: false },
};

export default function Page() {
  return <Home />;
}
