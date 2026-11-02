// /ptxp/docs — the first page (start). Private: proxy.ts.
import { page } from './pages';
import { DocsView } from './view';

export const dynamic = 'force-static';

export default function PtxpDocsIndex() {
  return <DocsView doc={page('start')!} />;
}
