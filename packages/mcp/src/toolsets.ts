// Toolsets: which product areas' tools a server registers, orthogonal to the
// permission groups (read/exec/write/manage/solve). A tool is registered only
// when its group is granted AND its area is chosen.
//
// Why: every registered tool's description and input schema go into the
// model's context on every turn. Measured on Dev (2026-12-15, 47 tools of the
// default read,exec,write grant), the browser area alone was 45% of those
// bytes (22 tools), and browsers are a per-org product that is off for most
// orgs, so most agents carried ~4.5k tokens of tools they could not use.

export type Toolset = 'sandbox' | 'volumes' | 'browser' | 'runners' | 'secrets' | 'apps';
export const ALL_TOOLSETS: Toolset[] = ['sandbox', 'volumes', 'browser', 'runners', 'secrets', 'apps'];
/** The areas a server registers when none are named: every one but apps, which is
 *  off for most orgs and loads only when named (hosted: `?toolsets=apps` or `?toolsets=all`). */
export const DEFAULT_TOOLSETS: Toolset[] = ALL_TOOLSETS.filter((t) => t !== 'apps');

/** The area a tool belongs to, from its name. Every tool is in exactly one. */
export function toolsetOf(tool: string): Toolset {
  if (tool.startsWith('browser_')) return 'browser';
  if (tool.startsWith('volume_') || tool.startsWith('sandbox_volume_')) return 'volumes';
  if (tool.startsWith('runner_')) return 'runners';
  if (tool.startsWith('app_')) return 'apps';
  if (tool.startsWith('secret_') || tool === 'sandbox_secrets_list') return 'secrets';
  // run_command, run_code, computer_*, fs_*, sandbox_* (create, list, delete, expose, egress), template_list.
  return 'sandbox';
}

/** The permission groups each toolset has tools in (toolsets.test.ts pins this to the real registrations). */
export const TOOLSET_GROUPS: Record<Toolset, readonly string[]> = {
  sandbox: ['read', 'exec', 'write', 'manage'],
  volumes: ['read', 'write', 'manage'],
  browser: ['read', 'exec', 'write', 'manage', 'solve'],
  runners: ['read', 'exec', 'manage'],
  secrets: ['read', 'manage'],
  apps: ['read', 'exec', 'write', 'manage'],
};

/** server.ts DEFAULT_PERMISSIONS, repeated here so this module stays import-free (toolsets.test.ts pins them equal). */
export const DEFAULT_GROUPS: readonly string[] = ['read', 'exec', 'write'];

/**
 * Would a server built with these groups and toolsets register any tool? Undefined means the
 * default for each. A server with no tool never answers tools/list (the MCP SDK sets up its tool
 * handlers on the first registration), so a caller refuses such a combination instead.
 */
export function registersAnyTool(groups: readonly string[] | undefined, toolsets: readonly Toolset[] | undefined): boolean {
  const g = new Set(groups ?? DEFAULT_GROUPS);
  return (toolsets ?? DEFAULT_TOOLSETS).some((t) => TOOLSET_GROUPS[t].some((p) => g.has(p)));
}
