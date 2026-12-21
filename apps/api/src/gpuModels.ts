// What a `gpu_type` is: a short name for a GPU model, or the PCI "vendor:device"
// id its host reports (host-agent gpu.go, hosts.metadata.gpus[].model). The one
// owner of the names. Any id works as a type without being listed here, so a
// card nobody named is still selectable; naming it later changes nothing for a
// sandbox that asked by id. A sandbox keeps the type it asked for
// (sandboxes.gpu_type), so never rename or remove a name.
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

// Ids from the public PCI ID database (pci-ids.ucw.cz, 2026-12-20). One name
// covers boards with the same chip and memory; a different memory size is
// another name (a100, a100-80gb). For one board of several, ask by id.
const GPU_TYPES = new Map<string, readonly string[]>([
  ['t4', ['10de:1eb8']],
  ['a10', ['10de:2236']],
  ['a40', ['10de:2235']],
  ['a100', ['10de:20b0', '10de:20b1', '10de:20f1']],        // 40 GB: SXM4, PCIe, PCIe
  ['a100-80gb', ['10de:20b2', '10de:20b5']],                // SXM4, PCIe
  ['h100', ['10de:2330', '10de:2331']],                     // 80 GB: SXM5, PCIe
  ['h200', ['10de:2335', '10de:233b']],                     // 141 GB: SXM5, NVL
  ['l4', ['10de:27b8']],
  ['l40', ['10de:26b5']],
  ['l40s', ['10de:26b9']],
  ['rtx-3090', ['10de:2204']],
  ['rtx-4090', ['10de:2684']],
  ['rtx-5090', ['10de:2b85']],
  ['rtx-a6000', ['10de:2230']],
  ['rtx-6000-ada', ['10de:26b1']],
  ['rtx-pro-4500', ['10de:2c31', '10de:2c3a']],             // workstation, server
  ['rtx-pro-6000', ['10de:2bb1', '10de:2bb4', '10de:2bb5']], // workstation, Max-Q, server
]);
const NAME_OF = new Map([...GPU_TYPES].flatMap(([name, ids]) => ids.map((id) => [id, name] as const)));

/** A type as a create may write it, lower-cased: a name, or a PCI id. */
export const GPU_TYPE_RE = /^(?:[0-9a-f]{4}:[0-9a-f]{4}|[a-z0-9][a-z0-9-]{0,31})$/;

/** The type of a device its host reports as `model`: its name, else the id itself. */
export const gpuTypeOf = (model: string): string => NAME_OF.get(model) ?? model;

/** The PCI ids a type stands for. */
export const gpuModelsOf = (type: string): readonly string[] => GPU_TYPES.get(type) ?? [type];

/** The device list a host agent sends (host-agent gpu.go gpuReport), at registration and on every heartbeat. */
export const HostGpusZ = z.array(z.object({
  bdf: z.string().max(16), model: z.string().max(16),
  state: z.enum(['free', 'assigned', 'resetting', 'quarantined']),
  why: z.string().transform((v) => v.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 500)).optional(),
})).min(1).max(64);

/** A host's GPUs (hosts.metadata.gpus, each with its type), or undefined when it has none or its list is not one. */
export function hostGpus(metadata: unknown): Array<z.infer<typeof HostGpusZ>[number] & { type: string }> | undefined {
  const gpus = HostGpusZ.safeParse((metadata as { gpus?: unknown } | null)?.gpus);
  return gpus.success ? gpus.data.map((g) => ({ ...g, type: gpuTypeOf(g.model) })) : undefined;
}

/** gpuTypeGate for a host row in hand. False while its list is unknown. */
export function hostServesGpuType(metadata: unknown, type: string): boolean {
  return hostGpus(metadata)?.every((g) => gpuModelsOf(type).includes(g.model)) ?? false;
}

/**
 * The GPUs a placement asks for. A caller with a count must say which type the
 * sandbox was created with (null: any), so no path that moves or restarts one
 * can drop it.
 */
export type GpuAsk = { gpus?: 0; gpuType?: null } | { gpus: number; gpuType: string | null };

/**
 * The condition that a host hands out this type, starting with AND; nothing
 * without a type.
 *
 * Every GPU of the host must be of it, not just enough of them. The host's agent
 * picks the devices and hosts.gpu_allocated is one count, so on a host with two
 * models neither side could promise which one a VM gets. With one model per
 * host gpu_total - gpu_allocated is that model's free count, and gpu_total
 * already leaves quarantined devices out. A quarantined one still counts as a
 * model here: a restart of the agent may bring it back.
 */
export function gpuTypeGate(gpus: number, type: string | null | undefined, md: SQL): SQL {
  if (gpus > 0 && type === undefined) throw new Error('a placement with GPUs must name their type, or null for any');
  if (!(gpus > 0) || !type) return sql``;
  const ids = sql.join(gpuModelsOf(type).map((id) => sql`${id}`), sql`, `);
  return sql` AND COALESCE((SELECT bool_and(COALESCE(g->>'model', '') IN (${ids}))
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${md}->'gpus') = 'array' THEN ${md}->'gpus' ELSE '[]'::jsonb END) g), false)`;
}
