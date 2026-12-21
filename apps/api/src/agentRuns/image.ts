// The `pt-agents` template: a sandbox with the coding agents installed.
//
// Like the default template (defaultTemplate.ts) it resolves in two steps: a
// registered template of that name if this environment has one, else this image
// through the inline-image path, which builds it once per organization and
// serves every later create from the content-addressed cache. So the versions
// below and the runner that drives them (runner.mjs) always ship together.

export const AGENTS_TEMPLATE = 'pt-agents';

/** npm package and pinned version of each agent in the image. runner.mjs speaks these versions' protocols. */
export const AGENT_PACKAGES: Record<string, { npm: string; version: string; bin: string }> = {
  'claude-code': { npm: '@anthropic-ai/claude-code', version: '2.1.352', bin: 'claude' },
  codex: { npm: '@openai/codex', version: '0.179.0', bin: 'codex' },
  opencode: { npm: 'opencode-ai', version: '1.19.6', bin: 'opencode' },
  pi: { npm: '@earendil-works/pi-coding-agent', version: '1.10.0', bin: 'pi' },
};

const PACKAGES = [
  'git', 'curl', 'ca-certificates', 'openssh-client', 'ripgrep', 'jq', 'unzip', 'procps', 'less',
  'build-essential', 'python3', 'python3-venv',
];

/** Where a run works when its request names no `cwd`. */
export const AGENTS_WORKDIR = '/workspace';

export function agentsImageSpec() {
  const npm = Object.values(AGENT_PACKAGES).map((p) => `${p.npm}@${p.version}`).join(' ');
  const versions = Object.values(AGENT_PACKAGES).map((p) => `${p.bin} --version`).join(' && ');
  return {
    base_image: 'node:22.21.1-bookworm-slim',
    steps: [
      { op: 'run' as const, cmd: `apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${PACKAGES.join(' ')} && rm -rf /var/lib/apt/lists/*` },
      // The --version calls fail the build on a package that installed but cannot run.
      { op: 'run' as const, cmd: `npm install -g --no-fund --no-audit ${npm} && npm cache clean --force && ${versions}` },
      { op: 'run' as const, cmd: `mkdir -p ${AGENTS_WORKDIR}` },
    ],
    default_cpu: 2,
    default_ram_mb: 2048,
    default_disk_gb: 8,
  };
}
