// Every post's cover on the site is a sandbox scene (components/sandbox-motion): the state change the post is about
// (a stop that keeps memory, a fork, a call that wakes a sandbox), drawn in the voxel grammar, so no two unrelated
// posts share a picture of nothing. The share card (lib/og-card.tsx coverImage, /blog-cover/<slug>/<dark|light>) still
// draws the voxel piece in `art`. Both live in this one table; a post can override the piece with `cover: <piece>`
// in its front matter, and a post with its own `image` shows that file instead. No photos, no other style.
import type { OgArt } from './og-copy';
import type { BlogFrontmatter } from './blog-schema';
import type { SceneName } from '@/components/sandbox-motion/scene-names';

export type CoverChoice = { art: OgArt; label: string; scene: SceneName };

/** slug → the piece that fits the post's topic, and that topic as the card's label. */
export const BLOG_COVERS: Record<string, CoverChoice> = {
  'agent-substrate': { art: 'scale', label: 'Kubernetes', scene: 'clone' },
  'agentcore-runtime-alternative': { art: 'pause', label: 'Agent runtimes', scene: 'archive' },
  'ai-agent-security-sandbox': { art: 'isolate', label: 'Security', scene: 'isolate' },
  'background-agents-infrastructure': { art: 'evaluations', label: 'Background agents', scene: 'create' },
  'cheapest-sandbox-for-ai-agents': { art: 'scale', label: 'Pricing', scene: 'stop' },
  'claude-code-remote': { art: 'coding-agents', label: 'Claude Code', scene: 'stop' },
  'cloudflare-sandbox-alternatives': { art: 'pause', label: 'Idle agent previews', scene: 'wake' },
  'code-execution-sandbox-ai-agents': { art: 'code-interpreter', label: 'Code execution', scene: 'isolate' },
  'code-interpreter-state': { art: 'code-interpreter', label: 'Code interpreter', scene: 'stop' },
  'coding-agent-start-times': { art: 'coding-agents', label: 'Coding agents', scene: 'create' },
  'computer-use-agent': { art: 'isolate', label: 'Browsers', scene: 'isolate' },
  'docker-sandboxes-alternative': { art: 'boot', label: 'Docker', scene: 'create' },
  'e2b-compatible-sandbox': { art: 'code-interpreter', label: 'E2B compatibility', scene: 'create' },
  'firecracker-vs-cloud-hypervisor': { art: 'hallmark', label: 'MicroVMs', scene: 'create' },
  'fly-machines-alternatives': { art: 'scale', label: 'Sandboxes', scene: 'stop' },
  'hosted-mcp-server-code-sandbox': { art: 'code-interpreter', label: 'Hosted MCP', scene: 'wake' },
  'kata-containers-vs-firecracker': { art: 'isolate', label: 'Isolation', scene: 'isolate' },
  'microvm-vs-gvisor-vs-container': { art: 'isolate', label: 'Isolation', scene: 'isolate' },
  'nvidia-openshell-alternatives': { art: 'research-agents', label: 'Agent runtimes', scene: 'isolate' },
  'railway-sandboxes-alternatives': { art: 'pause', label: 'Railway alternatives', scene: 'archive' },
  'rl-environments-fork': { art: 'fork', label: 'Reinforcement learning', scene: 'fork' },
  'runloop-alternatives': { art: 'pause', label: 'Agent devboxes', scene: 'clone' },
  'sandbox-preview-url': { art: 'coding-agents', label: 'Agent infrastructure', scene: 'wake' },
  'shared-volume-agent-sandboxes': { art: 'scale', label: 'Shared volumes', scene: 'volume' },
  'stop-keeps-memory': { art: 'pause', label: 'Persistence', scene: 'stop' },
  'sovereign-compute-for-ai-agents': { art: 'hallmark', label: 'Vision', scene: 'isolate' },
  // the test fixtures (test/fixtures/blog), so a preview with PT_BLOG_DIR shows real covers
  'fork-a-sandbox-per-eval': { art: 'evaluations', label: 'Evals', scene: 'fork' },
  'stop-keeps-processes': { art: 'pause', label: 'Persistence', scene: 'stop' },
};

const DEFAULT_ART: OgArt = 'hallmark';
const DEFAULT_SCENE: SceneName = 'create';

/** The cover a post shows: its front matter `cover`, else its row in the table, else the hallmark; labelled by topic. */
export function blogCover(post: Pick<BlogFrontmatter, 'cover' | 'tags'> & { slug: string }): CoverChoice {
  const row = BLOG_COVERS[post.slug];
  const label = row?.label ?? post.tags[0]?.replace(/-/g, ' ') ?? 'Blog';
  return { art: post.cover ?? row?.art ?? DEFAULT_ART, label, scene: row?.scene ?? DEFAULT_SCENE };
}
