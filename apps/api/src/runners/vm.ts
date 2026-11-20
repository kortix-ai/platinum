// Runners: the runner VM's lifecycle (runner_vms.state). Pure: no DB, no
// clock of its own.
//
//   creating ──► booting ──► idle ──► busy
//      │            │  └───────────────►│
//      └────────────┴───────┬───────────┘
//                           ▼
//                        reaping ──► done | failed
//
//   creating  the row exists first, before any sandbox: sandbox_id is a
//             placeholder (pendingId) and the runner's name is already fixed
//   booting   the sandbox exists (sandbox_id is real); it boots while the
//             runner is registered at GitHub (gh_runner_id once known)
//   idle      run-job.sh has the JIT config (ready_at): waiting for its job
//   busy      GitHub gave it a job (job_id, busy_at)
//   reaping   it is going: deregister at GitHub, delete the sandbox, then
//             done (a clean end) or failed. A step that fails stays here and
//             the next pass tries again.

export const VM_STATES = ['creating', 'booting', 'idle', 'busy', 'reaping', 'done', 'failed'] as const;
export type VmState = (typeof VM_STATES)[number];

/** A VM that exists, or may (it holds a slot under the org's cap until its sandbox is gone). */
export const LIVE_STATES: VmState[] = ['creating', 'booting', 'idle', 'busy', 'reaping'];

/** The sandbox id a row carries before its sandbox exists. Never a real sandbox id. */
export const pendingId = (runnerName: string) => `pending:${runnerName}`;
export const isPendingId = (id: string) => id.startsWith('pending:');
