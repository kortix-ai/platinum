// The memory of a VM as its own kernel counts it, out of what its host last reported (sandboxes.metadata.vmMem).

/** What it has, and what programs hold of that: file cache is not in it. Null where the report is not two whole numbers of bytes that go together. */
export function guestMemory(said: any): { total: number; used: number } | null {
  const total = said?.totalBytes, avail = said?.availBytes;
  return Number.isSafeInteger(total) && Number.isSafeInteger(avail) && total > 0 && avail >= 0 && avail <= total ? { total, used: total - avail } : null;
}
