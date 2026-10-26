// /brand/concepts/lab/blog — the blog index in the v2 system: filter chips on the
// left, two columns of generative covers. Titles come from real changes.

import type { Metadata } from 'next';
import { ConceptBar, Header, Footer } from '../_parts/chrome';
import BlogGrid from './blog-grid';
import '../site.css';

export const metadata: Metadata = {
  title: 'Lab blog concept',
  description: 'The Platinum blog index in the v2 brand system. A concept, not live.',
  robots: { index: false },
};

export default function BlogConcept() {
  return (
    <div className="bb lab">
      <ConceptBar />
      <Header active="Research" />
      <div className="wrap">
        <div className="blog-head">
          <span className="label">Blog</span>
          <h1 className="h-display">Latest from Platinum.<br /><span className="soft">Engineering notes, research and releases.</span></h1>
        </div>
        <BlogGrid />
      </div>
      <Footer />
    </div>
  );
}
