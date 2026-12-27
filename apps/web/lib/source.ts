import { docs } from '@/.source/server';
import { openapi } from '@/lib/openapi';
import { loader } from 'fumadocs-core/source';
import type { Root } from 'fumadocs-core/page-tree';
import {
  Archive, ArrowCircleUp, ArrowClockwise, Barricade, BracketsAngle, BracketsCurly, Browser, Camera, Certificate, Cloud, Code, Cpu, CreditCard, Cube, Database, DesktopTower, DownloadSimple, FilePy, FileTs, Gear, Gift, GithubLogo, Globe, Hammer, HardDrive, HardDrives, Key, Laptop, Layout, Lifebuoy, LockKey, MapTrifold, Memory, Network, OpenAiLogo, Package, Path, Play, Plug, PuzzlePiece, Rocket, Scroll, ShieldCheck, Sparkle, SquaresFour, Stack, Terminal, TerminalWindow, Toolbox, TreeStructure, WebhooksLogo,
} from '@phosphor-icons/react/dist/ssr';
import { AppWindow, ArrowsLeftRight, GitBranch, GitFork, Cylinder, Files, ListChecks, SlidersHorizontal, ArrowsOut, Buildings, Command, CubeFocus, Flag, ListBullets, Power, Timer, TreeView, Lightning, Robot, Scales, Wrench } from '@phosphor-icons/react/dist/ssr';
import { Recycle, ShareNetwork, Blueprint, Circuitry, Graph, Vault, FloppyDisk, Plugs, Folders, GearFine, ClockCounterClockwise, Wall, Lighthouse, MagicWand, RocketLaunch } from '@phosphor-icons/react/dist/ssr';
import { ClaudeMark } from '@/components/doc-marks';
import { createElement } from 'react';

// Sidebar icons. A docs page names one in its frontmatter (`icon: Rocket`). Some names are the ones the pages were
// first written with (Box, Layers…), each mapped to its Phosphor icon here; the rest are Phosphor names (Phosphor is
// the site's one icon set), plus Claude's mark (components/doc-marks.tsx). Every page in the sidebar has its
// own icon, or none: pages named after a product (agent frameworks, migrate, compare) carry none, since the name is
// what tells them apart. test/docs-sidebar.test.ts holds that.
const DOC_ICONS = {
  Recycle: Recycle,
  ShareNetwork: ShareNetwork,
  Blueprint: Blueprint,
  Circuitry: Circuitry,
  Graph: Graph,
  Vault: Vault,
  FloppyDisk: FloppyDisk,
  Plugs: Plugs,
  Folders: Folders,
  GearFine: GearFine,
  ClockCounterClockwise: ClockCounterClockwise,
  Wall: Wall,
  MagicWand: MagicWand,
  Lighthouse: Lighthouse,
  RocketLaunch: RocketLaunch,
  Archive: Archive,
  ArrowCircleUp: ArrowCircleUp,
  Barricade: Barricade,
  Box: Cube,
  Braces: BracketsCurly,
  Browser: Browser,
  Camera: Camera,
  Certificate: Certificate,
  ClaudeMark: ClaudeMark,
  Cloud: Cloud,
  Code: Code,
  Cpu: Cpu,
  CreditCard: CreditCard,
  Database: Database,
  DesktopTower: DesktopTower,
  Download: DownloadSimple,
  FilePy: FilePy,
  FileTs: FileTs,
  FolderTree: TreeStructure,
  Gift: Gift,
  ArrowsOut: ArrowsOut,
  ListBullets: ListBullets,
  Power: Power,
  Files: Files,
  ListChecks: ListChecks,
  Sliders: SlidersHorizontal,
  Timer: Timer,
  TreeView: TreeView,
  GitFork: GitFork,
  GithubLogo: GithubLogo,
  Globe: Globe,
  Hammer: Hammer,
  HardDrive: HardDrive,
  KeyRound: Key,
  Laptop: Laptop,
  Layers: Stack,
  LayoutDashboard: Layout,
  LayoutGrid: SquaresFour,
  LifeBuoy: Lifebuoy,
  LockKeyhole: LockKey,
  Map: MapTrifold,
  Memory: Memory,
  Network: Network,
  OpenAiLogo: OpenAiLogo,
  Package: Package,
  Play: Play,
  Plug: Plug,
  PuzzlePiece: PuzzlePiece,
  RefreshCw: ArrowClockwise,
  Rocket: Rocket,
  ScrollText: Scroll,
  Server: HardDrives,
  Settings: Gear,
  ShieldCheck: ShieldCheck,
  Sparkles: Sparkle,
  Terminal: Terminal,
  TerminalWindow: TerminalWindow,
  Toolbox: Toolbox,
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
          // The generated API pages sit in one folder under the "API reference" heading. With no meta file of its
          // own, Fumadocs named it after its directory: the sidebar read "API reference", then "Api".
          folder(node, folderPath) {
            // /docs/api itself (api-index.tsx) is no generated page, so the folder names it as its index: the sidebar
            // shows the root folder that holds the current URL, and without this it fell back to the guides there.
            return folderPath === 'api' ? { ...node, name: 'Endpoints', icon: createElement(BracketsAngle), root: true, index: { type: 'page', name: 'API reference', url: '/docs/api' } } : node;
          },
          // Each `---Group---` separator and the pages under it become one collapsible folder, closed by default;
          // the folder holding the current page opens itself.
          root(node) {
            return { ...node, children: groupSeparators(node.children) };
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

// Each sidebar group's icon (a `---Group---` in docs/meta.json), shown on its dropdown row and in the eyebrow over its
// pages. None repeats a page's icon. A one-page group shows its page instead, with the page's own icon.
export const GROUP_ICONS: Record<string, typeof Flag> = {
  'Get started': Flag,
  Sandboxes: CubeFocus,
  Browsers: AppWindow,
  Volumes: Cylinder,
  'CI runners': GitBranch,
  'Run code': Lightning,
  'Templates & builds': Wrench,
  'SDKs & CLI': Command,
  Account: Buildings,
  'Agent frameworks': Robot,
  Migrate: ArrowsLeftRight,
  Compare: Scales,
  // the eyebrow over a one-page group's page (Inference)
  Products: SquaresFour,
};

type TreeNode = Root['children'][number];
function groupSeparators(children: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  let group: Extract<TreeNode, { type: 'folder' }> | null = null;
  for (const child of children) {
    if (child.type === 'separator') {
      const Icon = typeof child.name === 'string' ? GROUP_ICONS[child.name] : undefined;
      group = { type: 'folder', name: child.name ?? '', icon: child.icon ?? (Icon ? createElement(Icon) : undefined), children: [], defaultOpen: false, collapsible: true, $id: `group:${String(child.$id ?? child.name)}` };
      out.push(group);
    } else if (group && !(child.type === 'folder' && child.root)) {
      group.children.push(child);
    } else {
      out.push(child);
    }
  }
  // A group of one page is a product, not a section: show the page itself as a top-level link.
  return out.map((n) => (n.type === 'folder' && !n.root && n.children.length === 1 && n.children[0].type === 'page' ? n.children[0] : n));
}
