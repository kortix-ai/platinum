// The ONE definition of "this host is sick".
//
// A host_event is either a HOST-HEALTH signal (the machine itself is failing)
// or a WORKLOAD outcome (something ran on it and did not work). Conflating them
// is how a bad template, a broken image, or a tenant retrying a typo'd
// Dockerfile turns into "a host is melting down".
//
// The reconciler's auto-drain has understood this since 2026-08-03 and carries a
// long comment explaining why it is a POSITIVE ALLOW-LIST and not a deny-list: a
// deny-list silently re-introduces the outage every time someone adds a new
// per-sandbox error kind. ch_died and invm_unreachable slipped past the old
// `NOT IN (failed_start, cmd_failed)` filter and could drain a whole host when
// one bad image panicked ~10 guests.
//
// The ALERTS never got that treatment. host_error_spike ("a single host emitted
// N error events in 5m — host melting down") and recurring_failure both counted
// raw severity='error' with no kind predicate, so they counted precisely the
// per-sandbox kinds the auto-drain deliberately excludes BY NAME. On 2026-08-07
// that meant a tenant's failed builds and a stalled resume were reported as host
// health.
//
// Exported from one module so the drain and the alerts cannot drift: the next
// per-sandbox error kind someone adds is excluded from BOTH for free, which is
// the property that stops this recurring.
export const HOST_HEALTH_KINDS = ['self_test_fail', 'host_lost', 'proxy_unreachable'] as const;

export type HostHealthKind = (typeof HOST_HEALTH_KINDS)[number];
