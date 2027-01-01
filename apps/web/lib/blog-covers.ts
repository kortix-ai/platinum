// Every post's cover: one existing voxel piece (public/brand/voxel/) drawn by the share-card renderer
// (lib/og-card.tsx coverImage) at /blog-cover/<slug>/<dark|light>, and the topic the pages print beside it. No photos, no other
// illustration style. The piece for each post lives in this one table; a post can override it with `cover: <piece>`
// in its front matter, and a post with its own `image` shows that file instead.
import type { OgArt } from './og-copy';
import type { BlogFrontmatter } from './blog-schema';

export type CoverChoice = { art: OgArt; label: string };

/** slug → the piece that fits the post's topic, and that topic as the card's label. */
export const BLOG_COVERS: Record<string, CoverChoice> = {
  'agent-substrate': { art: 'scale', label: 'Kubernetes' },
  'agentcore-runtime-alternative': { art: 'pause', label: 'Agent runtimes' },
  'ai-agent-security-sandbox': { art: 'isolate', label: 'Security' },
  'background-agents-infrastructure': { art: 'evaluations', label: 'Background agents' },
  'cheapest-sandbox-for-ai-agents': { art: 'scale', label: 'Pricing' },
  'claude-code-remote': { art: 'coding-agents', label: 'Claude Code' },
  'cloudflare-sandbox-alternatives': { art: 'pause', label: 'Idle agent previews' },
  'code-execution-sandbox-ai-agents': { art: 'code-interpreter', label: 'Code execution' },
  'code-interpreter-state': { art: 'code-interpreter', label: 'Code interpreter' },
  'coding-agent-start-times': { art: 'coding-agents', label: 'Coding agents' },
  'computer-use-agent': { art: 'isolate', label: 'Browsers' },
  'docker-sandboxes-alternative': { art: 'boot', label: 'Docker' },
  'e2b-compatible-sandbox': { art: 'code-interpreter', label: 'E2B compatibility' },
  'firecracker-vs-cloud-hypervisor': { art: 'hallmark', label: 'MicroVMs' },
  'fly-machines-alternatives': { art: 'scale', label: 'Sandboxes' },
  'hosted-mcp-server-code-sandbox': { art: 'code-interpreter', label: 'Hosted MCP' },
  'kata-containers-vs-firecracker': { art: 'isolate', label: 'Isolation' },
  'microvm-vs-gvisor-vs-container': { art: 'isolate', label: 'Isolation' },
  'nvidia-openshell-alternatives': { art: 'research-agents', label: 'Agent runtimes' },
  'railway-sandboxes-alternatives': { art: 'pause', label: 'Railway alternatives' },
  'rl-environments-fork': { art: 'fork', label: 'Reinforcement learning' },
  'runloop-alternatives': { art: 'pause', label: 'Agent devboxes' },
  'sandbox-preview-url': { art: 'coding-agents', label: 'Agent infrastructure' },
  'shared-volume-agent-sandboxes': { art: 'scale', label: 'Shared volumes' },
  'stop-keeps-memory': { art: 'pause', label: 'Persistence' },
  'sovereign-compute-for-ai-agents': { art: 'hallmark', label: 'Vision' },
  // the test fixtures (test/fixtures/blog), so a preview with PT_BLOG_DIR shows real covers
  'fork-a-sandbox-per-eval': { art: 'evaluations', label: 'Evals' },
  'stop-keeps-processes': { art: 'pause', label: 'Persistence' },
};

const DEFAULT_ART: OgArt = 'hallmark';

/** The cover a post shows: its front matter `cover`, else its row in the table, else the hallmark; labelled by topic. */
export function blogCover(post: Pick<BlogFrontmatter, 'cover' | 'tags'> & { slug: string }): CoverChoice {
  const row = BLOG_COVERS[post.slug];
  const label = row?.label ?? post.tags[0]?.replace(/-/g, ' ') ?? 'Blog';
  return { art: post.cover ?? row?.art ?? DEFAULT_ART, label };
}
