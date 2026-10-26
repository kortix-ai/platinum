// /brand/explorations/cold-chrome/blog — the Cold Chrome log index. An
// exploration, not live.

import type { Metadata } from 'next';
import BlogView from './view';

export const metadata: Metadata = {
  title: 'Cold Chrome log — exploration',
  robots: { index: false },
};

export default function ColdChromeBlog() {
  return <BlogView />;
}
