package vold

// What a crash-consistent save costs that no brake can win back, and what
// the mount does about it.
//
// A cadence commit past the RPO's cut deadline is taken crash-consistently
// (commit.go rpoCrashCut), and its image is a clean filesystem only after
// the guest's journal is replayed into it. That replay costs what the
// journal's log holds, not what the guest writes while it runs. On prod
// (main2, 2026-12-03 19:39-20:09) each one took ~48 s, so the next commit
// began with its oldest write ~50 s old: past the deadline again, cut
// crash-consistently again, replayed again. The guest was never asked to
// freeze for 22 minutes (it froze at once when it finally was), every save
// of its root disk took ~50 s, and the brake slowed its writes for an age
// that slowing them could not shorten.
//
//   - A mount whose replays are expensive (replayCost, an EWMA of this
//     mount's) gives the guest a short sync past the deadline instead
//     (crashSyncBudget): a sync that answers inside it proves the guest is
//     not writing hard, and its freeze is the short one of any cadence
//     commit. A sync that runs out cuts crash-consistently at once, as
//     before, having cost at most the budget.
//   - The brake judges the unsaved age less the replay time the oldest
//     unsaved write has waited through (fixedStages), the way the drain
//     leaves a chunked index out (uploadTime): slowing writers cannot
//     shorten either. The breach alert still goes by the whole age.
//   - The at-risk warning adds the replay the next save is expected to
//     cost when the last one was crash-consistent: it warns of the breach
//     such a save is heading into, and says why.

import (
	"sync"
	"sync/atomic"
	"time"
)

const (
	// crashSyncWorth is the replay cost from which a crash-consistent save
	// is dearer than a short sync try; below it the cut is taken at once.
	crashSyncWorth = 4 * time.Second
	// The sync budget past the deadline: a quarter of the replay cost,
	// between these.
	crashSyncMin = time.Second
	crashSyncMax = 5 * time.Second
	// fixedRing is how many closed stages fixedStages remembers: more than
	// the commits one unsaved write can wait through before it breaches.
	fixedRing = 16
)

// fixedStages remembers when this mount's commits were in a stage no brake
// can shorten (a crash epoch's journal replay, its wait for a replay slot
// included), as monoclock stamps.
type fixedStages struct {
	mu   sync.Mutex
	ring [fixedRing][2]int64
	next int
	open int64 // start of the stage in progress (0: none)
}

func (f *fixedStages) begin(now int64) {
	f.mu.Lock()
	f.open = now
	f.mu.Unlock()
}

// end closes the stage in progress, if any.
func (f *fixedStages) end(now int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.open == 0 {
		return
	}
	f.ring[f.next%fixedRing] = [2]int64{f.open, now}
	f.next++
	f.open = 0
}

// within is the stage time that fell in [since, now].
func (f *fixedStages) within(since, now int64) time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	add := func(from, to int64) {
		if from < since {
			from = since
		}
		if to > now {
			to = now
		}
		if to > from {
			n += to - from
		}
	}
	for _, s := range f.ring {
		add(s[0], s[1])
	}
	if f.open != 0 {
		add(f.open, now)
	}
	return time.Duration(n)
}

// replayCosts is a mount's record of its crash-consistent saves' replays.
type replayCosts struct {
	// ewma is the replay time of this mount's crash epochs (ns; 0: none
	// measured), lastCrash whether its last commit try was one.
	ewma      atomic.Int64
	lastCrash atomic.Bool
}

func (r *replayCosts) note(d time.Duration) {
	v := int64(d)
	if old := r.ewma.Load(); old > 0 {
		v = (old + v) / 2
	}
	r.ewma.Store(v)
}

func (r *replayCosts) cost() time.Duration { return time.Duration(r.ewma.Load()) }

// crashSyncBudget is how long a cadence commit past the cut deadline gives
// the guest's sync before it is cut crash-consistently (0: it is cut at
// once, the replay being cheap or never measured).
func (m *Mount) crashSyncBudget() time.Duration {
	c := m.replays.cost()
	if c < crashSyncWorth {
		return 0
	}
	return min(max(c/4, crashSyncMin), crashSyncMax)
}

// pendingReplay is the replay the save of the oldest unsaved write is
// expected to cost: this mount's replay cost while its last commit was cut
// crash-consistently, else none.
func (m *Mount) pendingReplay() time.Duration {
	if !m.replays.lastCrash.Load() {
		return 0
	}
	return m.replays.cost()
}
