// /ptxp/docs/install.md — the page's Markdown, verbatim (../pages.ts). Private: proxy.ts.
import { raw } from '../pages';

export const dynamic = 'force-static';
export const revalidate = false;

export function GET() {
  return raw('install');
}
