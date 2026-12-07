// The dashboard's getting-started guide (app/dashboard/agent-guide.tsx): a pixel cube in the corner that hands the
// user one prompt to paste into their coding agent. Everything the guide decides lives here, pure, so
// test/agent-guide.test.ts can pin it without a browser.
//
// The prompt never carries an API key. Coding agents refuse or flag a pasted live key, and a key in a chat
// transcript is a leak. The agent runs `pt login` instead: the CLI opens /cli-auth in this browser, the signed-in
// user approves, and the key lands in ~/.config/platinum/credentials (mode 0600) without passing through the chat.

/** The subset of GET /v1/auth/me `features` the guide reads. */
export type GuideFeatures = {
  browsersEnabled?: boolean;
  volumes?: boolean;
  runnersEnabled?: boolean;
  namedInferenceEnabled?: boolean;
};

export type GuideProduct = { key: string; label: string; line: string; doc: string };

const SITE = 'https://www.platinum.dev';

/** What this org can use, in the order the prompt lists it. Each line is checked against its docs page. */
export function guideProducts(f: GuideFeatures | null | undefined): GuideProduct[] {
  const all: Array<GuideProduct & { on: boolean }> = [
    { key: 'sandboxes', label: 'Sandboxes', on: true, doc: '/docs/sandboxes',
      line: 'microVMs that boot in about 400 ms. Run code, tests, agents and previews; stop, resume or fork them.' },
    { key: 'browsers', label: 'Browsers', on: !!f?.browsersEnabled, doc: '/docs/browsers',
      line: 'Chromium in a sandbox that stays signed in between runs, over CDP.' },
    { key: 'volumes', label: 'Volumes', on: !!f?.volumes, doc: '/docs/volumes',
      line: 'file systems that outlive sandboxes. Mount one into one sandbox or many.' },
    { key: 'templates', label: 'Templates', on: true, doc: '/docs/templates',
      line: 'any Docker image becomes the image a sandbox boots from.' },
    // The dashboard calls inference "AI Gateway" (owner call 12-07); the docs page and the API keep "inference".
    { key: 'inference', label: 'AI Gateway', on: f?.namedInferenceEnabled !== false, doc: '/docs/inference',
      line: 'open models behind an OpenAI-compatible API.' },
    { key: 'runners', label: 'Runners', on: !!f?.runnersEnabled, doc: '/docs/runners',
      line: 'GitHub Actions jobs, each in its own fresh sandbox.' },
  ];
  return all.filter((p) => p.on).map(({ on: _on, ...p }) => p);
}

/** The API a CLI on this lane must call. Production is the CLI's default, so it needs nothing. */
export function apiUrlForHost(hostname: string): string | null {
  if (hostname === 'dev.platinum.dev' || hostname === 'preview.platinum.dev') return 'https://api-dev.platinum.dev';
  if (hostname === 'staging.platinum.dev') return 'https://api-staging.platinum.dev';
  return null;
}

/** `--org` only when the user has more than one organization, so `pt login` cannot mint the key in the wrong one. */
export function loginCommand(orgSlug: string | null | undefined, orgCount: number): string {
  return orgSlug && orgCount > 1 ? `pt login --org ${orgSlug}` : 'pt login';
}

export function buildAgentPrompt(o: {
  features: GuideFeatures | null | undefined;
  orgSlug?: string | null;
  orgCount?: number;
  apiUrl?: string | null;
}): string {
  const products = guideProducts(o.features).map((p) => `- ${p.label}: ${p.line}`);
  const env = o.apiUrl ? `   export PLATINUM_API_URL=${o.apiUrl}\n` : '';
  return [
    'Set up Platinum for this project, then show me where it helps.',
    '',
    `Platinum (${SITE}) gives AI agents cloud computers:`,
    ...products,
    `Docs index for agents: ${SITE}/llms.txt`,
    '',
    '1. Install the CLI: npm install -g @platinum-dev/cli',
    `2. Log in:\n${env}   ${loginCommand(o.orgSlug, o.orgCount ?? 1)}`,
    '   It opens my browser and I approve. The key is saved in ~/.config/platinum/credentials.',
    '   Never ask me to paste an API key into this chat. If you cannot open a browser here,',
    '   ask me to set PLATINUM_API_KEY in your environment instead.',
    '3. Give yourself Platinum tools: pt mcp init claude (or cursor, windsurf).',
    '4. Prove it works:',
    '   id=$(pt sandbox create -t pt-base -q)',
    "   pt sandbox exec $id 'uname -a'",
    '   pt sandbox rm $id',
    '5. Read this project. Suggest the 3 places where Platinum adds the most, one line each.',
    '   Build the one I pick.',
  ].join('\n');
}

/** Where a dismissal is kept: per person, so another account in the same browser still gets its guide. */
export const guideHiddenKey = (userId: string) => `pt.guide.hidden.${userId}`;

/**
 * Whether the guide opens on its own. `?new` (or the ⌘K command) always opens it. Otherwise it is for someone who
 * has not connected anything yet: no API key they can see (a member sees only their own) and not hidden before.
 * `pt login` mints a key, so a user whose agent finished the setup stops seeing it on the next load.
 */
export function guideOpensOnLoad(o: { summoned: boolean; hidden: boolean; keyCount: number | null }): boolean {
  if (o.summoned) return true;
  if (o.hidden) return false;
  return o.keyCount === 0;
}
