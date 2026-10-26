// Earlier brand concepts are internal working material: viewable locally and
// on preview deployments, a 404 on production. They also stay noindex.

import { notFound } from 'next/navigation';

export default function ConceptsLayout({ children }: { children: React.ReactNode }) {
  if (process.env.VERCEL_ENV === 'production') notFound();
  return children;
}
