// A host refusal of a snapshot is the caller's to act on, not a 500.
//
// The host agent refuses a scrubbed snapshot (scrub_env / clear_ssh_keys) when
// the guest's agent cannot prove it removes the secret
// (host-agent snapshot.go scrubSupportErr, #1619). The control plane used to
// pass that through as `500 snapshot failed`, which tells a client to retry the
// same request forever. Both refusals have a cause the caller can fix, so they
// get a status and a machine code.

export type SnapshotRefusal = { status: 409 | 503; code: string; error: string };

const UNSUPPORTED = "snapshot refused: this sandbox's template was built with an agent";
const UNVERIFIABLE = 'snapshot refused: could not confirm the guest agent removes secrets';

/** The HTTP answer for a failed snapshot command's error message, or null for a real failure. */
export function snapshotRefusal(message: string | null | undefined): SnapshotRefusal | null {
  const m = message ?? '';
  if (m.includes(UNSUPPORTED)) {
    return {
      status: 409, code: 'scrub_unsupported_agent',
      error: "this sandbox's template predates the agent that can scrub secrets: rebuild the template and snapshot a sandbox created from it, or snapshot without scrub_env/clear_ssh_keys",
    };
  }
  if (m.includes(UNVERIFIABLE)) {
    return {
      status: 503, code: 'scrub_unverifiable',
      error: "could not confirm the guest agent removes secrets for scrub_env/clear_ssh_keys; retry, the agent did not answer its capability probe",
    };
  }
  return null;
}
