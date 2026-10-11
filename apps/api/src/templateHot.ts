import { cfgNumber, K } from './config';

// How long a template keeps its CAS chunks pinned on a host's disk after it was
// last used (or built), and the window the warmer prefetches in (api/hosts.ts).
// The host sweep keeps a template's chunks only while it is HOT; a cold one is
// still LISTED, so the S3 sweep keeps protecting it, and a create that needs it
// again fetches the chunks from L2/S3 once. The template ROOTFS is kept
// independently by the host (sweepUnusedTemplateRootfs), so a shorter chunk-pin
// window only costs a cold-start refetch for a template reused after BOTH its
// rootfs and its chunks are already gone.
//
// Measured on prod 2026-10-07: ready templates were pinned on every host
// forever; 8.66 TiB of the EU fleet's chunk caches (~1.7 TiB a host, a quarter
// of each 6.8 TB disk) belonged only to templates nobody had started a sandbox
// from in 3+ days, mostly one Kortix Dev CI template per commit. Of 11,680
// creates that week, 5 came from a template idle that long. On 2026-10-11 that
// same idle-template cache (a libremax migration churning CI templates) filled
// host disks to ENOSPC during a placement burst — the cache had eaten the
// headroom the placement guards (scheduler.ts diskOverProvisionGate) reserve.
//
// Now a runtime config (overcommit.template_hot_hours, default 48) so an
// operator can shrink the pinned cache live, exactly like overcommit.ram_alloc_ratio.
// Read PER CALL so a change propagates fleet-wide within the config refresh.
export const templateHotHours = (): number => cfgNumber(K.TEMPLATE_HOT_HOURS);
