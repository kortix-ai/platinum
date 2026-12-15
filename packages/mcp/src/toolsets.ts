// Toolsets: which product areas' tools a server registers, orthogonal to the
// permission groups (read/exec/write/manage/solve). A tool is registered only
// when its group is granted AND its area is chosen.
//
// Why: every registered tool's description and input schema go into the
// model's context on every turn. Measured on Dev (2026-12-15, 47 tools of the
// default read,exec,write grant), the browser area alone was 45% of those
// bytes (22 tools), and browsers are a per-org product that is off for most
// orgs, so most agents carried ~4.5k tokens of tools they could not use.

export type Toolset = 'sandbox' | 'volumes' | 'browser' | 'runners' | 'secrets';
export const ALL_TOOLSETS: Toolset[] = ['sandbox', 'volumes', 'browser', 'runners', 'secrets'];

/** The area a tool belongs to, from its name. Every tool is in exactly one. */
export function toolsetOf(tool: string): Toolset {
  if (tool.startsWith('browser_')) return 'browser';
  if (tool.startsWith('volume_') || tool.startsWith('sandbox_volume_')) return 'volumes';
  if (tool.startsWith('runner_')) return 'runners';
  if (tool.startsWith('secret_') || tool === 'sandbox_secrets_list') return 'secrets';
  // run_command, run_code, fs_*, sandbox_* (create, list, delete, expose, egress), template_list.
  return 'sandbox';
}
