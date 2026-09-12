// A Shared Volume backed by the distributed engine enforces two limits:
// bytes and a file-count (inode) quota. The backend enforcement is engine
// truth and keeps the raw term — this module is the customer-facing funnel
// that turns "inode" into "files and folders" and decides when a usage
// level is worth interrupting the tenant about. One place, so the number
// format and the 80%/100% thresholds can't drift between the volumes table
// and the details drawer.

/** Locale-formatted with thousands separators, e.g. 23421 -> "23,421". */
export function formatFileCount(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return Math.max(0, Math.trunc(n)).toLocaleString();
}

// The quota is checked well before it bites: an unused volume sitting at
// 80% is already worth a heads-up, not just the ones that are already stuck.
const NEARING_RATIO = 0.8;

export interface FileCountNotice {
  level: 'nearing' | 'reached';
  title: string;
  detail: string;
}

/**
 * Threshold state for the file-count quota, or `null` when there is nothing
 * to say. A missing or zero quota reads as "unset", never as "100% full" —
 * dividing by it would hand back NaN/Infinity, so it is checked out before
 * the ratio is ever computed rather than trusted to clamp itself.
 */
export function fileCountNotice(used: unknown, quota: unknown): FileCountNotice | null {
  const usedN = Number(used);
  const quotaN = Number(quota);
  if (!Number.isFinite(usedN) || !Number.isFinite(quotaN) || quotaN <= 0) return null;
  const ratio = usedN / quotaN;
  if (ratio >= 1) {
    return {
      level: 'reached',
      title: 'This volume has reached its file-count limit.',
      detail: 'Delete files or increase the limit.',
    };
  }
  if (ratio >= NEARING_RATIO) {
    return {
      level: 'nearing',
      title: 'This volume is nearing its file-count limit.',
      detail: `${formatFileCount(usedN)} of ${formatFileCount(quotaN)} files and folders used.`,
    };
  }
  return null;
}
