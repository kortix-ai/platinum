import { source } from '@/lib/source';
import { DocsPage, DocsBody, DocsTitle, DocsDescription } from 'fumadocs-ui/page';
import defaultMdxComponents, { createRelativeLink } from 'fumadocs-ui/mdx';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import { Callout } from 'fumadocs-ui/components/callout';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { OpenAPIPage } from '@/components/api-page';
import { PageActions } from '@/components/page-actions';
import { Mermaid } from '@/components/mermaid';
import { ExpandableTable } from '@/components/expandable-table';
import { ScrollTable } from '@/components/scroll-table';
import { DocsIndex } from '../index-page';
import { ApiIndex } from '../api-index';
import { getPageImage } from '@/lib/og';
import { LastUpdated } from '@/components/last-updated';
import { LASTMOD } from '@/lib/lastmod';
import { SITE_ORIGIN } from '@/lib/site';
import { docsBreadcrumbs, docsJsonLd, docsTitle, jsonLdScript, pageLastModified } from '@/lib/docs-seo';
import { getBreadcrumbItems } from 'fumadocs-core/breadcrumb';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';

type DocsPageEntry = NonNullable<ReturnType<typeof source.getPage>>;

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
      <DocsPage toc={page.data.toc} full>
        <StructuredData page={page} title={title} updated={updated} />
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
    <DocsPage toc={(page.data as any).toc}>
      <StructuredData page={page} title={title} description={page.data.description} updated={updated} />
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
