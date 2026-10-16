// Package chunkclass names what a CAS chunk is for and why a host fetched it.
//
// The class travels with every L2 request (the X-Platinum-Cache-Class header)
// so a cache node can account for, and later rank, what it holds: a template
// chunk is read by every create in the region, a snapshot chunk by at most one
// resume, a read-path fill by nobody we know of yet. The cause travels only on
// the host: it labels a materialize so its S3 reads can be attributed to the
// operation that paid for them.
//
// Both ride the context rather than every signature between the caller and the
// L2 client, because the path in between (materialize, per-SHA singleflight,
// the cas.EncodedChunkCache interface) is shared by every caller and knows
// nothing about either.
package chunkclass

import (
	"context"
	"time"
)

// Header is the request header that carries the class to a cache node.
const Header = "X-Platinum-Cache-Class"

// Classes. Unknown ("") is what an older host sends and what a node indexes
// for an object it found on disk with no recorded class.
const (
	Template   = "template"
	SnapMem    = "snap-mem"
	SnapRootfs = "snap-rootfs"
	Fill       = "fill"
	Demote     = "demote"
	Vol        = "vol"
)

// All lists the classes in their stable index order (index 0 is unknown).
// Counters and persisted state are indexed by position, so append only.
var All = []string{"", Template, SnapMem, SnapRootfs, Fill, Demote, Vol}

// Index returns the class's position in All, or 0 (unknown) for anything not
// listed, so a malformed header can never index past a counter array.
func Index(class string) int {
	for i, c := range All {
		if i > 0 && c == class {
			return i
		}
	}
	return 0
}

// Name is Index's inverse; out-of-range is unknown.
func Name(i int) string {
	if i <= 0 || i >= len(All) {
		return ""
	}
	return All[i]
}

// Label is the display form: "unknown" for the empty class.
func Label(i int) string {
	if n := Name(i); n != "" {
		return n
	}
	return "unknown"
}

// Strength orders classes by how much a node should want to keep them, for
// the one decision that needs it: a duplicate PUT of an object already held
// under another class keeps the stronger of the two.
func Strength(class string) int {
	switch class {
	case Template:
		return 4
	case SnapMem, SnapRootfs:
		return 3
	case Demote:
		return 2
	case Fill, Vol:
		return 1
	}
	return 0
}

// ForFill is the class a read-path fill is offered under. A template chunk
// stays a template: every create in the region reads it, whoever first missed
// it. Any other chunk becomes a fill, because the read that missed it says
// nothing about whether anything still references it.
func ForFill(class string) string {
	if class == Template {
		return Template
	}
	return Fill
}

// Causes: the operation a materialize ran for.
const (
	CauseCreate      = "create"      // a sandbox booting from a template
	CauseResume      = "resume"      // sandbox.start fetching its own stop snapshot
	CauseFetch       = "fetch"       // sandbox.fetch_snap: a move to this host
	CausePrewarm     = "prewarm"     // sandbox.warm_chunks: a snapshot pushed ahead of a resume
	CauseWarm        = "warm"        // the background template warmer
	CauseUnarchive   = "unarchive"   // sandbox.unarchive
	CauseMaterialize = "materialize" // template.materialize prefetch
	CausePatch       = "patch"       // template patch base
	CauseVolume      = "volume"      // volume gateway seed
)

// Labels are what a fetch carries down to the L2 client and the tier counters.
type Labels struct {
	Class string
	Cause string
	// SnapshotAge is how long ago the snapshot being read was uploaded; zero
	// when unknown or not a snapshot.
	SnapshotAge time.Duration
}

type ctxKey struct{}

// With returns ctx carrying l.
func With(ctx context.Context, l Labels) context.Context {
	return context.WithValue(ctx, ctxKey{}, l)
}

// WithClass replaces only the class, keeping cause and age.
func WithClass(ctx context.Context, class string) context.Context {
	l := From(ctx)
	l.Class = class
	return With(ctx, l)
}

// From returns the labels on ctx, or the zero Labels.
func From(ctx context.Context) Labels {
	if ctx == nil {
		return Labels{}
	}
	l, _ := ctx.Value(ctxKey{}).(Labels)
	return l
}
