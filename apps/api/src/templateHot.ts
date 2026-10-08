// How long a template's chunks stay pinned on a host's disk after it was last
// used (or built), and the window the warmer prefetches in (api/hosts.ts).
// The host sweep keeps a template only while it is HOT; a cold one is still
// LISTED, so the S3 sweep keeps protecting it, and a create that needs it
// again fetches the chunks from L2/S3 once.
//
// Measured on prod 2026-10-07: ready templates pinned on every host forever,
// and the warmer had copied every new one to all five hosts. 8.66 TiB of the
// EU fleet's chunk caches (~1.7 TiB a host, a quarter of each 6.8 TB disk)
// belonged only to templates nobody had started a sandbox from in 3+ days,
// mostly one Kortix Dev CI template per commit. Of 11,680 creates that week,
// 5 came from a template idle that long. 72 h matches the host's own idle
// eviction of a template's rootfs (sweepUnusedTemplateRootfs).
export const TEMPLATE_HOT_HOURS = 72;
