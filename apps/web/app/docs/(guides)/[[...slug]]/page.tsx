import { GROUP_ICONS, source } from '@/lib/source';
import { BookOpenText, BracketsAngle, HardDrives } from '@phosphor-icons/react/dist/ssr';
import { createElement, type ReactNode } from 'react';
import { DocsPage, DocsBody, DocsTitle, DocsDescription } from 'fumadocs-ui/page';
import defaultMdxComponents, { createRelativeLink } from 'fumadocs-ui/mdx';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import { Callout } from 'fumadocs-ui/components/callout';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { OpenAPIPage } from '@/components/api-page';
import { PageActions } from '@/components/page-actions';
import { Mermaid } from '@/components/mermaid';
import { SandboxMotion } from '@/components/sandbox-motion/scenes';
import { ExpandableTable } from '@/components/expandable-table';
import { ScrollTable } from '@/components/scroll-table';
import { DocsIndex } from '../index-page';
import { ApiIndex } from '../api-index';
import { getPageImage } from '@/lib/og';
import { LastUpdated } from '@/components/last-updated';
import { DocsTOC } from '@/components/docs-toc';
import { LASTMOD } from '@/lib/lastmod';
import { SITE_ORIGIN } from '@/lib/site';
import { docsBreadcrumbs, docsJsonLd, docsTitle, jsonLdScript, pageLastModified } from '@/lib/docs-seo';
import { getBreadcrumbItems } from 'fumadocs-core/breadcrumb';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';

type DocsPageEntry = NonNullable<ReturnType<typeof source.getPage>>;

/** The page's section in the sidebar ("Sandboxes", "Inside a sandbox"…), shown over its title as a `// section` eyebrow:
 *  the nearest separator or folder above it in the page tree. A folder's own index page (Self-hosting › Architecture
 *  opens architecture/index.md) takes the section the folder sits in. */
// The eyebrow over a page's title: the sidebar group it sits in, that group's icon (lib/source.ts GROUP_ICONS, or a
// folder's own icon), and where the page sits in the group ("1 of 2"). A page at the top of the tree is a one-page
// group, a product: its eyebrow is "Products", with no position.
type Section = { name: string; icon: ReactNode; position?: { at: number; of: number } };
function sectionOf(page: DocsPageEntry): Section {
  type Node = { type: string; name?: unknown; icon?: ReactNode; url?: string; index?: Node; children?: Node[] };
  const label = (n: Node) => (typeof n.name === 'string' ? n.name : '');
  const products: Section = { name: 'Products', icon: createElement(GROUP_ICONS.Products) };
  // `siblings` are the entries of the group `section` names: a folder's children (separators never remain at the top)
  const find = (nodes: Node[], above: Section | null): Section | null => {
    let section = above;
    const siblings = nodes.filter((n) => n.type !== 'separator');
    const at = (n: Node) => ({ at: siblings.indexOf(n) + 1, of: siblings.length });
    for (const n of nodes) {
      if (n.type === 'separator' && label(n)) section = { name: label(n), icon: n.icon };
      else if (n.type === 'page' && n.url === page.url) return section ? { ...section, position: at(n) } : products;
      else if (n.type === 'folder' && n.index?.url === page.url) return section;
      else if (n.type === 'folder' && n.children) {
        const hit = find(n.children, label(n) ? { name: label(n), icon: n.icon } : section);
        if (hit !== null) return hit;
      }
    }
    return null;
  };
  const found = find(source.pageTree.children as Node[], null);
  if (found?.name) return found;
  // the tabs other than Documentation: their pages sit in a root folder, which the walk above does not name
  if (page.url.startsWith('/docs/api/')) return { name: 'API reference', icon: createElement(BracketsAngle) };
  if (page.url.startsWith('/docs/frameworks')) return { name: 'Agent frameworks', icon: createElement(GROUP_ICONS['Agent frameworks']) };
  if (page.url.startsWith('/docs/self-hosting')) return { name: 'Self-hosting', icon: createElement(HardDrives) };
  return { name: 'Documentation', icon: createElement(BookOpenText) };
}

function Eyebrow({ page }: { page: DocsPageEntry }) {
  const { name, icon, position } = sectionOf(page);
  return (
    <span className="pt-docs-eyebrow">
      {icon ? <span className="pt-docs-eyebrow-icon" aria-hidden>{icon}</span> : null}
      <span>{name}</span>
      {position && position.of > 1 ? <span className="pt-docs-eyebrow-pos">· {position.at} of {position.of}</span> : null}
    </span>
  );
}

/** The curved "On this page" rail (components/docs-toc.tsx) in place of Fumadocs' straight one. */
const TOC = { component: <DocsTOC /> };

// BreadcrumbList + TechArticle for one page (lib/docs-seo.ts), from what the page shows: its H1, the description
// under it (guides only: an API page shows none), the "Last updated" date and fumadocs' breadcrumb folders.
function StructuredData({ page, title, description, updated }: {
  page: DocsPageEntry;
  title: string;
  description?: string;
  updated?: string;
}) {
  const crumbs = docsBreadcrumbs(getBreadcrumbItems(page.url, source.pageTree), { url: page.url, title });
  const data = docsJsonLd({ origin: SITE_ORIGIN, url: page.url, title, description, dateModified: updated, crumbs });
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(data) }} />;
}

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  // /docs root — the designed landing, not a markdown page.
  if (!slug || slug.length === 0) return <DocsIndex />;
  // /docs/api is a folder of virtual pages with no index — designed one instead.
  if (slug.length === 1 && slug[0] === 'api') return <ApiIndex />;
  const page = source.getPage(slug);
  if (!page) notFound();
  const title = page.data.title ?? slug.join('/');
  // The page's source file's last commit, the date its sitemap entry carries (app/sitemap.ts).
  const updated = pageLastModified(LASTMOD, page);

  // Virtual pages from the live OpenAPI spec: schema tables + playground.
  if (page.data && 'getOpenAPIPageProps' in page.data) {
    return (
      // the `// group` eyebrow names the resource, so the breadcrumb above it would say the same thing twice
      <DocsPage toc={page.data.toc} full breadcrumb={{ enabled: false }}>
        <StructuredData page={page} title={title} updated={updated} />
        <Eyebrow page={page} />
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsBody>
          <OpenAPIPage {...(page.data as any).getOpenAPIPageProps()} />
        </DocsBody>
      </DocsPage>
    );
  }

  const MDX = (page.data as any).body;
  const mdUrl = `/md/${slug.join('/')}`;
  return (
    <DocsPage toc={(page.data as any).toc} tableOfContent={TOC} breadcrumb={{ enabled: false }}>
      <StructuredData page={page} title={title} description={page.data.description} updated={updated} />
      <Eyebrow page={page} />
      {page.data.title ? <DocsTitle>{page.data.title}</DocsTitle> : null}
      {page.data.description ? <DocsDescription>{page.data.description}</DocsDescription> : null}
      <LastUpdated iso={updated} />
      <PageActions mdUrl={mdUrl} />
      <DocsBody>
        <MDX
          components={{
            ...defaultMdxComponents,
            Tab,
            Tabs,
            Callout,
            Mermaid,
            SandboxMotion,
            ExpandableTable,
            table: ScrollTable,
            Step,
            Steps,
            a: createRelativeLink(source, page),
          }}
        />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export async function generateMetadata(props: {
  params: Promise<{ slug?: string[] }>;
}): Promise<Metadata> {
  const { slug } = await props.params;
  if (!slug || slug.length === 0) {
    return {
      title: 'Documentation',   // layout.tsx template: "Documentation — Platinum"
      description: 'Hardware-isolated sandboxes for AI agents. Guides and interactive API reference.',
      alternates: { canonical: '/docs' },
    };
  }
  if (slug.length === 1 && slug[0] === 'api') {
    return {
      title: 'API reference',   // layout.tsx template: "API reference — Platinum"
      description: 'Every endpoint of the Platinum REST API, generated from the OpenAPI spec with an interactive playground.',
      alternates: { canonical: '/docs/api' },
    };
  }
  const page = source.getPage(slug);
  if (!page) return { title: 'Page not found' };
  const image = getPageImage(page);
  // The page's own title first, then " — Platinum Docs", shortened or dropped past 60 characters (docsTitle).
  const title = docsTitle(page.data.title ?? slug.join('/'));
  return {
    title: { absolute: title },   // the layout template would add a second "— Platinum"
    description: page.data.description,
    alternates: { canonical: page.url },
    openGraph: {
      title,
      description: page.data.description,
      type: 'article',
      images: [{ url: image.url, width: image.width, height: image.height }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description: page.data.description,
      images: [image.url],
    },
  };
}
