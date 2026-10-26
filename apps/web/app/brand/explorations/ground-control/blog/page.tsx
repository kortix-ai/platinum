// /brand/explorations/ground-control/blog — the Ground Control flight log.

import type { Metadata } from 'next';
import Log from './log';

export const metadata: Metadata = { title: 'Ground Control flight log — exploration', robots: { index: false } };

export default function GroundControlBlog() {
  return <Log />;
}
