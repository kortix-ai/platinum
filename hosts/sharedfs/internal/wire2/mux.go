package wire2

// Host aggregator (hostd) sessions.
//
// A hostd terminates the wire2 connections of every sandbox on its host and
// carries them to metad over a few "mux" connections (Hello.Mux = true).
// Each guest stays its own client as far as metad is concerned: every FReq
// on a mux connection names the guest's session, and metad runs it with the
// guest's identity, so leases (holder + epoch fencing), lock owners, the
// idempotency table and the By/Epoch/Overwrote fields of events are all
// per guest, exactly as with a direct connection.
//
//   - ReqL.SCid / SEp: the guest's Hello ClientID / Epoch.
//   - ReqL.SOid: the guest's own request id. It is the idempotency key
//     (with SCid, SEp), so a retry of the same guest request through any
//     hostd and any upstream connection is deduplicated. ReqL.ID stays the
//     per-connection id that matches the response; metad echoes it.
//   - Recall.Cid / Ep: on a mux connection a recall names the session it is for.
//   - OSessEnd{SCid, SEp}: the guest left; metad stops watching that
//     session's recall doorbell (it restarts on the session's next lease or
//     renew). No response.
//
// metad orders conflicting in-flight requests per session, never across
// sessions (so one guest's recall flush is never queued behind another
// guest's op that waits for that very recall).
//
// The event stream of a mux connection is the volume's ordinary stream; the
// hostd fans it out to its guests.

const OSessEnd = "sessend"

// Interest filtering (hostd). A hostd delivers to a guest only the events
// that touch an inode or directory in the guest's interest set (plus the
// guest's own events, and everything to a guest whose Hello says All).
// The set starts as Hello.Interest (the client's cached inodes, dirs and
// open files, so a reconnect to a new or restarted hostd loses nothing),
// grows with every inode a request names or a response/event returns to
// the guest, and shrinks on the next connect, or explicitly:
//   - OUninterest{Inos}: the guest dropped these from its caches (answered
//     by the hostd itself, never forwarded).
//
// Filtered-out events still advance the guest's position: the hostd sends
// head-only FEvents frames (no events, Head = position) at a bounded rate.
const OUninterest = "uninterest"

// MuxReq is embedded in ReqL (lease.go).
type MuxReq struct {
	SCid string `json:"scid,omitempty"`
	SEp  string `json:"sep,omitempty"`
	SOid uint64 `json:"soid,omitempty"`
	// OUninterest
	Inos []uint64 `json:"inos,omitempty"`
}
