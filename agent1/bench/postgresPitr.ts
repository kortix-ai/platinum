// E3 — live PostgreSQL point-in-time recovery against the agent1-only archive.
// The remote guard restores into a disposable cluster and never overwrites the
// live data directory. It emits no database or object-storage credentials.

export interface PostgresPitrReport {
  benchVersion: 15;
  layer: 'L3-durability';
  case: 'e3-postgres-pitr';
  lane: 'agent1';
  startedAt: string;
  restorePoint: string;
  baseBackupSec: number;
  archiveLagSec: number;
  rtoSec: number;
  rpoSec: 0;
  preTargetMarkerVerified: boolean;
  postTargetMarkerExcluded: boolean;
  invariantHeld: boolean;
  notes: string[];
}

export async function runPostgresPitr(lane: string): Promise<PostgresPitrReport> {
  if (lane !== 'agent1') throw new Error(`postgres-pitr harness is agent1-only (got lane=${lane})`);
  const proc = Bun.spawn(['ssh', 'agent1-cp', 'bash /opt/platinum/infra/postgres-pitr.sh verify'], {
    stdout: 'pipe', stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 5 * 60_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (code !== 0) throw new Error(`agent1 PostgreSQL PITR drill failed (${code}): ${stderr.trim().slice(-600)}`);
  let report: PostgresPitrReport;
  try { report = JSON.parse(stdout.trim()) as PostgresPitrReport; }
  catch { throw new Error(`agent1 PostgreSQL PITR drill returned invalid JSON: ${stdout.trim().slice(0, 300)}`); }
  if (report.benchVersion !== 15 || report.case !== 'e3-postgres-pitr' || report.lane !== 'agent1') {
    throw new Error('agent1 PostgreSQL PITR drill returned the wrong benchmark contract');
  }
  return report;
}
