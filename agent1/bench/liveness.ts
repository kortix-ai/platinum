// The cheap liveness gate that REPLACES the old 100/100 scorecard. Not a
// benchmark — a 30-second "is the lane alive end-to-end" check for CI / cycle
// start: one real sandbox, create → exec → delete. Pass/fail, no score.
import type { Provider } from "./provider.ts";

export async function liveness(p: Provider): Promise<{ ok: boolean; detail: string }> {
  let id: string | undefined;
  try {
    id = await p.create({ cpu: 1, ram_mb: 1024, disk_gb: 5 }, { waitReady: true, timeoutMs: 120_000 });
    const r = await p.exec(id, ["sh", "-c", "echo live && uname -m"]);
    const ok = r.code === 0 && r.stdout.includes("live");
    return { ok, detail: ok ? `sandbox ${id} exec ok: ${r.stdout.trim().replace(/\n/g, " ")}` : `exec bad: code=${r.code}` };
  } catch (e: any) {
    return { ok: false, detail: `liveness failed: ${e?.message ?? e}` };
  } finally {
    if (id) await p.destroy(id).catch(() => {});
  }
}
