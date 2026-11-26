// The one-line migration: rewrite every `runs-on:` that names a GitHub-hosted
// Linux runner (or another runner cloud's label) to a Platinum label.
// Line-based on purpose: it leaves comments, anchors and formatting exactly as
// they were. Pure: no config, no DB.

import { LABEL_PREFIX, VCPUS, parseLabel, type Vcpu } from './labels';

export type Change = { line: number; from: string; to: string };
export type Skip = { line: number; value: string; why: string };

const nearestVcpu = (n: number): Vcpu => VCPUS.find(v => v >= n) ?? 32;
const label = (vcpu: Vcpu, image: string) => `${LABEL_PREFIX}-${vcpu}vcpu-ubuntu-${image}`;

function mapLabel(raw: string, vcpu: Vcpu): string | { skip: string } {
  const v = raw.trim().replace(/^['"]|['"]$/g, '');
  if (v.includes('${{')) return { skip: 'expression: set the variable it reads to a Platinum label instead' };
  if (v.startsWith('[') || v === 'self-hosted') return { skip: 'self-hosted label set' };
  if (parseLabel(v)) return { skip: 'already on Platinum' };
  if (/^(windows|macos)-/.test(v)) return { skip: 'Windows and macOS runners are not offered yet' };
  if (v === 'ubuntu-latest' || v === 'ubuntu-24.04') return label(vcpu, '2404');
  if (v === 'ubuntu-22.04') return label(vcpu, '2204');
  // GitHub's arm64 runners map like-for-like; until there are arm64 hosts
  // such a job waits ("no arm64 machines") instead of running on x64.
  const arm = /^ubuntu-(24|22)\.04-arm$/.exec(v);
  if (arm) return label(vcpu, `${arm[1]}04-arm`);
  // Other runner clouds spell size, image and architecture in the label; keep all three.
  const m = /^[a-z]+-(\d+)vcpu-ubuntu-(2204|2404)(-arm)?$/.exec(v);
  if (m) return label(nearestVcpu(Number(m[1])), `${m[2]}${m[3] ?? ''}`);
  const gh = /^ubuntu-(?:latest|24\.04|22\.04)-(\d+)-?cores?$/.exec(v);
  if (gh) return label(nearestVcpu(Number(gh[1])), '2404');
  if (/-arm(64)?$/.test(v)) return { skip: 'unrecognised ARM label' };
  return { skip: 'unrecognised label' };
}

export function migrateWorkflow(yaml: string, vcpu: Vcpu = 2): { yaml: string; changes: Change[]; skipped: Skip[] } {
  const changes: Change[] = [];
  const skipped: Skip[] = [];
  const lines = yaml.split('\n').map((line, i) => {
    const m = /^(\s*(?:-\s*)?runs-on:\s*)([^#\n]*?)(\s*(?:#.*)?)$/.exec(line);
    if (!m || !m[2]) return line;
    const out = mapLabel(m[2], vcpu);
    if (typeof out !== 'string') {
      skipped.push({ line: i + 1, value: m[2].trim(), why: out.skip });
      return line;
    }
    changes.push({ line: i + 1, from: m[2].trim(), to: out });
    return `${m[1]}${out}${m[3] ?? ''}`;
  });
  return { yaml: lines.join('\n'), changes, skipped };
}

/** Why a pasted workflow can't be read ("isn't valid YAML", "has no jobs"), or null when it reads. */
export function yamlProblem(yaml: string): string | null {
  if (!yaml.trim()) return 'Paste a workflow to convert it.';
  let doc: unknown;
  try { doc = (Bun as any).YAML.parse(yaml); } catch { return "This isn't valid YAML, so nothing was converted."; }
  const jobs = doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>).jobs : undefined;
  if (!jobs || typeof jobs !== 'object') return 'This workflow has no jobs: section, so nothing was converted.';
  return null;
}
