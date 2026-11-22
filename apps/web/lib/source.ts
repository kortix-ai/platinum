import { docs } from '@/.source/server';
import { openapi } from '@/lib/openapi';
import { loader } from 'fumadocs-core/source';
import { icons } from 'lucide-react';
import { createElement } from 'react';

// One unified tree: the markdown guides plus virtual pages generated from the
// live OpenAPI spec (under /docs/api). `page.type` is 'docs' | 'openapi'.
export const source = loader(
  {
    docs: docs.toFumadocsSource(),
    openapi: await openapi.staticSource({
      baseDir: 'api',
      groupBy: 'tag',
      meta: { folderStyle: 'folder' },
    }),
  },
  {
    baseUrl: '/docs',
    plugins: [openapi.loaderPlugin()],
    // A page's `sidebarTitle` labels it in the sidebar: the compare pages' titles are written for search
    // ("Daytona alternative: run the Daytona SDK on Platinum microVMs") and wrapped to three lines there.
    pageTree: {
      transformers: [
        {
          file(node, file) {
            const data = file ? (this.storage.read(file) as { data?: { sidebarTitle?: unknown } } | undefined)?.data : undefined;
            return typeof data?.sidebarTitle === 'string' ? { ...node, name: data.sidebarTitle } : node;
          },
        },
      ],
    },
    // Sidebar icons: pages name a lucide icon in frontmatter (`icon: Rocket`).
    icon(icon) {
      if (icon && icon in icons) return createElement(icons[icon as keyof typeof icons]);
    },
  },
);
