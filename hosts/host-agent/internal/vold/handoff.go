package vold

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"
)

// A handoff (a host-agent restart, or a mount whose overlays faulted) ends
// this daemon's work so the next one can take its mounts over. A commit try
// cut short leaves its epoch frozen, and the next daemon commits it again
// under the same id. Before its submit that is safe: nothing names the
// commit yet. After it, two processes have done one commit's work: on jang,
// 2026-11-02, the retry's index bytes replaced the ones the control plane
// had recorded, and every merge based on that commit failed with
// "index.bin sha mismatch". So the submit is a point of no return: a try
// that reached it is waited for, within handoffTotal, and cancelled
// only past it (a control plane slow to answer). A retry that adopts the
// commit's recorded index (#2522) is the backstop then, as for a process
// that dies mid-submit.

// HandoffDrain is how long a handoff lets the commit tries in flight finish
// on their own. Past it, the ones not yet submitting are cut, and the
// submitting ones are waited for until handoffTotal from the handoff's
// start. Every try still running then is cancelled, submitting or not, with
// the daemon, and handoffAbortWait bounds the wait for them. (Variables for
// tests.)
//
// handoffTotal bounds the drain and the wait for submits together. The
// host's volume work waits for the next daemon within a start's budget (60
// s, cmd/host-agent volWaitStart), and a never-started sandbox whose start
// ran out of it fails for good: the old daemon's exit, and the next one's
// recovery (~100 ms), must fit well inside it. A submit cut past it (on
// jang over a day: p90 11.7 s, p99 40 s) is left to the next daemon's
// retry, which adopts the index the control plane recorded (#2522, and its
// repair of a mismatched sha).
var (
	HandoffDrain     = 20 * time.Second
	handoffTotal     = 40 * time.Second
	handoffAbortWait = 5 * time.Second
)

// HandoffWait is how long a daemon asked to hand off may take to exit. The
// host-agent starts no other daemon before it has exited, and treats one
// still running past this as wedged.
func HandoffWait() time.Duration { return handoffTotal + handoffAbortWait + 10*time.Second }

// errHandoffCut is the cause a handoff cancels a try with.
var errHandoffCut = errors.New("vold: cut short by a handoff")

// HandingOff reports whether Handoff has begun.
func (d *Daemon) HandingOff() bool { return d.handoff.Load() }

// commitTry is one commit try in flight (commitEpochFinish).
type commitTry struct {
	mu         sync.Mutex
	cancel     context.CancelCauseFunc
	submitting bool
	cut        bool
}

// beginTry registers a commit try. It is refused (false) once a handoff is
// past its drain.
func (d *Daemon) beginTry() (*commitTry, bool) {
	d.triesMu.Lock()
	defer d.triesMu.Unlock()
	if d.triesCut {
		return nil, false
	}
	if d.tries == nil {
		d.tries = map[*commitTry]struct{}{}
	}
	t := &commitTry{}
	d.tries[t] = struct{}{}
	return t, true
}

func (d *Daemon) endTry(t *commitTry) {
	d.triesMu.Lock()
	delete(d.tries, t)
	d.triesMu.Unlock()
}

// setCancel gives the try the cancel of its context. A try cut before it
// had one is cancelled now.
func (t *commitTry) setCancel(cancel context.CancelCauseFunc) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.cancel = cancel
	if t.cut {
		cancel(errHandoffCut)
	}
}

// submit marks the try past its point of no return. False: a handoff cut it
// first, and it must not submit.
func (t *commitTry) submit() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.cut {
		return false
	}
	t.submitting = true
	return true
}

// cutTries cancels every try not yet submitting and refuses new ones. It
// returns how many it cut and how many are submitting.
func (d *Daemon) cutTries() (cut, submitting int) {
	d.triesMu.Lock()
	defer d.triesMu.Unlock()
	d.triesCut = true
	for t := range d.tries {
		t.mu.Lock()
		if t.submitting {
			submitting++
		} else if !t.cut {
			t.cut = true
			cut++
			if t.cancel != nil {
				t.cancel(errHandoffCut)
			}
		}
		t.mu.Unlock()
	}
	return cut, submitting
}

// cancelTries cancels every try, submitting or not: the last resort, once
// the handoff reached handoffTotal. A flush's try runs on its RPC's
// context, which the daemon's cancel does not reach.
func (d *Daemon) cancelTries() {
	d.triesMu.Lock()
	defer d.triesMu.Unlock()
	d.triesCut = true
	for t := range d.tries {
		t.mu.Lock()
		t.cut = true
		if t.cancel != nil {
			t.cancel(errHandoffCut)
		}
		t.mu.Unlock()
	}
}

// enterIndexReport admits a late index to its report stage (the root over
// the commit's key, then the report), which a handoff waits for. Refused
// once a handoff began.
func (d *Daemon) enterIndexReport() (func(), bool) {
	d.triesMu.Lock()
	defer d.triesMu.Unlock()
	if d.handoff.Load() {
		return nil, false
	}
	d.idxReporting++
	return func() {
		d.triesMu.Lock()
		d.idxReporting--
		d.triesMu.Unlock()
	}, true
}

// inFlight counts the tries and late-index reports still running.
func (d *Daemon) inFlight() int {
	d.triesMu.Lock()
	defer d.triesMu.Unlock()
	return len(d.tries) + d.idxReporting
}

// Handoff settles the commits in flight, then stops serving (Shutdown).
// drain is how long the tries get to finish on their own before the ones
// not yet submitting are cut: HandoffDrain for an upgrade, 0 for a handoff
// that must be quick (a faulted mount's). On return every commit lock is
// held, and nothing is in flight but what the last-resort cancel could not
// end: no commit can start before the process exits.
//
// It runs once: the handoff RPC and SIGTERM can both call it, and a second
// call waits for the first (with the first's drain) instead of racing it for
// the commit locks, cancelling tries the first waits on, and then blocking on
// the freeze locks the first's Shutdown holds.
func (d *Daemon) Handoff(drain time.Duration) {
	d.handoffOnce.Do(func() { d.handOff(drain) })
}

func (d *Daemon) handOff(drain time.Duration) {
	t0 := time.Now()
	// Under triesMu: a late index checks it there (enterIndexReport).
	d.triesMu.Lock()
	d.handoff.Store(true)
	d.triesMu.Unlock()
	d.idxClose()
	ms := d.All()
	for _, m := range ms {
		// No cut ahead starts once the handoff began (cutAhead), and one
		// freezing the guest now is called off: its commit is the next
		// daemon's.
		m.stopCut()
	}
	held := make([]bool, len(ms))
	// settle waits until until for every commit lock and for nothing to be
	// in flight; it returns how much is left.
	settle := func(until time.Time) int {
		for {
			left := 0
			for i, m := range ms {
				if held[i] {
					continue
				}
				if m.commitMu.TryLock() {
					held[i] = true
				} else {
					left++
				}
			}
			left += d.inFlight()
			if left == 0 || !time.Now().Before(until) {
				return left
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	end := t0.Add(handoffTotal)
	drainEnd := t0.Add(drain)
	if drainEnd.After(end) {
		drainEnd = end
	}
	left := settle(drainEnd)
	if left > 0 {
		cut, sub := d.cutTries()
		log.Printf("[vold] handoff: %d in flight after %s; cut %d tries before their submit, waiting for %d submitting", left, time.Since(t0).Round(time.Millisecond), cut, sub)
		left = settle(end)
	}
	if left > 0 {
		log.Printf("[vold] handoff: %d still in flight after %s; cancelling them (a submit that landed is adopted by the next daemon's retry)", left, handoffTotal)
		d.cancelTries()
		d.cancel()
		left = settle(time.Now().Add(handoffAbortWait))
	}
	if left > 0 {
		log.Printf("[vold] handoff: %d still in flight after the cancel; exiting in %s", left, time.Since(t0).Round(time.Millisecond))
	} else {
		log.Printf("[vold] handoff: nothing in flight after %s", time.Since(t0).Round(time.Millisecond))
	}
	d.Shutdown()
}
