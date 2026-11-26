import { docs } from '@/.source/server';
import { openapi } from '@/lib/openapi';
import { loader } from 'fumadocs-core/source';
import {
  Archive, ArrowClockwise, ArrowsLeftRight, BracketsCurly, Camera, Cpu, CreditCard, Cube, Database, DownloadSimple, Gear, Gift, Globe, Hammer, HardDrive, HardDrives, Key, Layout, Lifebuoy, LockKey, MapTrifold, Package, Path, Play, Plug, Robot, Rocket, Scroll, ShieldCheck, Sparkle, SquaresFour, Stack, Terminal, TerminalWindow, TreeStructure, WebhooksLogo,
} from '@phosphor-icons/react/dist/ssr';
import { createElement } from 'react';

// Sidebar icons. A docs page names one in its frontmatter (`icon: Rocket`). The names are the ones the pages were
// written with; each maps to its Phosphor icon here (Phosphor is the site's one icon set). A Phosphor name works too.
const DOC_ICONS = {
  Archive: Archive,
  ArrowRightLeft: ArrowsLeftRight,
  Bot: Robot,
  Box: Cube,
  Boxes: Cube,
  Braces: BracketsCurly,
  Camera: Camera,
  Container: Package,
  Cpu: Cpu,
  CreditCard: CreditCard,
  Database: Database,
  Download: DownloadSimple,
  FolderTree: TreeStructure,
  Gift: Gift,
  Globe: Globe,
  Hammer: Hammer,
  HardDrive: HardDrive,
  KeyRound: Key,
  Layers: Stack,
  LayoutDashboard: Layout,
  LayoutGrid: SquaresFour,
  LifeBuoy: Lifebuoy,
  LockKeyhole: LockKey,
  Map: MapTrifold,
  Play: Play,
  Plug: Plug,
  RefreshCw: ArrowClockwise,
  Rocket: Rocket,
  ScrollText: Scroll,
  Server: HardDrives,
  ServerCog: HardDrives,
  Settings: Gear,
  ShieldCheck: ShieldCheck,
  Sparkles: Sparkle,
  SquareTerminal: TerminalWindow,
  Terminal: Terminal,
  Waypoints: Path,
  Webhook: WebhooksLogo,
} as const;
const PHOSPHOR_BY_NAME: Record<string, (typeof DOC_ICONS)[keyof typeof DOC_ICONS]> = Object.fromEntries(
  Object.values(DOC_ICONS).map((C) => [C.displayName ?? '', C]),
);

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
    // Sidebar icons: DOC_ICONS above.
    icon(icon) {
      const C = icon ? (DOC_ICONS[icon as keyof typeof DOC_ICONS] ?? PHOSPHOR_BY_NAME[icon]) : undefined;
      if (C) return createElement(C);
    },
  },
);
