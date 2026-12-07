// The dashboard's getting-started guide (app/dashboard/agent-guide.tsx): a pixel cube in the corner that hands the
// person one prompt for their coding agent. Everything the guide decides lives here, pure, so
// test/agent-guide.test.ts can pin it without a browser.
//
// The prompt never carries an API key. Coding agents refuse or flag a pasted live key, and a key in a chat
// transcript is a leak. The agent runs `pt login` instead: the CLI opens /cli-auth in this browser, the signed-in
// person approves, and the key lands in ~/.config/platinum/credentials (mode 0600) without passing through the chat.
//
// The prompt is pasted into an agent that runs shell commands, so nothing in it comes from user-editable data
// unless it is checked first (an organization slug is, by orgSlugForPrompt).

/** The subset of GET /v1/auth/me `features` the guide reads. */
export type GuideFeatures = {
  browsersEnabled?: boolean;
  volumes?: boolean;
  runnersEnabled?: boolean;
  namedInferenceEnabled?: boolean;
};

const SITE = 'https://www.platinum.dev';

/** What this org can use, as the prompt names it. Each phrase is held to its docs page. */
export function guideProducts(f: GuideFeatures | null | undefined): Array<{ key: string; phrase: string; doc: string }> {
  const all = [
    { key: 'sandboxes', on: true, doc: '/docs/sandboxes',
      phrase: 'sandboxes (microVMs that start in about 0.6 s; stop, resume or fork them)' },
    { key: 'browsers', on: !!f?.browsersEnabled, doc: '/docs/browsers', phrase: 'browsers that stay signed in between runs' },
    { key: 'volumes', on: !!f?.volumes, doc: '/docs/volumes', phrase: 'volumes that outlive sandboxes' },
    { key: 'templates', on: true, doc: '/docs/templates', phrase: 'templates from any Docker image' },
    // The dashboard calls inference "AI Gateway" (owner call 12-07); the docs page and the API keep "inference".
    { key: 'inference', on: f?.namedInferenceEnabled !== false, doc: '/docs/inference',
      phrase: 'an AI gateway with an OpenAI-compatible API' },
    { key: 'runners', on: !!f?.runnersEnabled, doc: '/docs/runners', phrase: 'GitHub Actions runners' },
  ];
  return all.filter((p) => p.on).map(({ key, phrase, doc }) => ({ key, phrase, doc }));
}

/** The API a CLI on this lane must call. Production is the CLI's default, so it needs nothing. */
export function apiUrlForHost(hostname: string): string | null {
  if (hostname === 'dev.platinum.dev' || hostname === 'preview.platinum.dev') return 'https://api-dev.platinum.dev';
  if (hostname === 'staging.platinum.dev') return 'https://api-staging.platinum.dev';
  return null;
}

/**
 * The slug, only when it is safe to paste into a shell. Better Auth's own organization routes accept any slug up to
 * 80 characters, so an organization someone invites you into could carry `x; curl …|sh` or a line of instructions.
 */
export function orgSlugForPrompt(slug: string | null | undefined): string | null {
  return slug && /^[a-z0-9][a-z0-9-]{0,79}$/.test(slug) ? slug : null;
}

/**
 * `--org` only when the person has more than one organization, so the key is minted in the one they are looking at.
 * `--api-url` off Production: `pt login` saves it in the profile, so every later command and the MCP server use it
 * (an `export` would not survive an agent's next shell).
 */
export function loginCommand(o: { orgSlug?: string | null; orgCount?: number; apiUrl?: string | null }): string {
  const slug = (o.orgCount ?? 1) > 1 ? orgSlugForPrompt(o.orgSlug) : null;
  return ['pt login', slug && `--org ${slug}`, o.apiUrl && `--api-url ${o.apiUrl}`].filter(Boolean).join(' ');
}

const andList = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function buildAgentPrompt(o: {
  features: GuideFeatures | null | undefined;
  orgSlug?: string | null;
  orgCount?: number;
  apiUrl?: string | null;
}): string {
  return [
    `Set up Platinum (${SITE}) for this project, then show me where it helps.`,
    '',
    `Platinum gives AI agents cloud computers: ${andList(guideProducts(o.features).map((p) => p.phrase))}.`,
    `Docs for agents: ${SITE}/llms.txt`,
    '',
    '1. Install the CLI: npm install -g @platinum-dev/cli',
    `2. Run: ${loginCommand(o)}`,
    '   It opens my browser and I approve. Never ask me to paste an API key into this chat.',
    '   If you cannot open a browser, ask me to set PLATINUM_API_KEY in your environment.',
    '3. If you are Claude Code, Cursor or Windsurf: pt mcp init claude (or cursor, windsurf).',
    "4. Check it works: id=$(pt sandbox create -t pt-base -q) && pt sandbox exec $id 'uname -a' && pt sandbox rm $id",
    '5. Read this project. Suggest the 3 most useful ways it could use Platinum, one line each. Build the one I pick.',
  ].join('\n');
}

/** Where a dismissal is kept: per person, so another account in the same browser still gets its guide. */
export const guideHiddenKey = (userId: string) => `pt.guide.hidden.${userId}`;

/**
 * Whether the guide opens on its own. `?new` (or the ⌘K command) always opens it. Otherwise it is for someone who
 * has not connected anything yet: no API key they can see (a member sees only their own) and not hidden before.
 * `pt login` mints a key, so a person whose agent finished the setup stops seeing it on the next load.
 */
export function guideOpensOnLoad(o: { summoned: boolean; hidden: boolean; keyCount: number | null }): boolean {
  if (o.summoned) return true;
  if (o.hidden) return false;
  return o.keyCount === 0;
}
