package main

// THE HOST HAD FIVE BOUNDS AND NONE OF THEM WAS ON THE DISK.
//
// 2026-08-14 03:00 UTC, prod ams-3: 101 sandbox.create in ten minutes, p50 135 s,
// max 1,274.6 s. Every stage but one was flat — waitGuestReady 1,026 → 1,039 ms,
// setupTAP 21 → 22 ms, chStart 0 ms — while cloneRootfs went 2,248 → 361,519 ms.
// cloneGate(4) was running its full width throughout; the slots were held by
// clones making no progress, because the OTHER four gates were putting their own
// reflinks on the same XFS at the same time and nothing counted the total.
//
// Two independent defects, and this file pins both.
//
// 1. NO AGGREGATE. Ten `cp --reflink` sites, four bounded by cloneGate(4), one by
//    backupPauseGate(1), five bounded by nothing at all. Now: one bound, sized
//    from measurement rather than analogy — see reflinkGate's doc comment for the
//    12-clone-backlog table that shows throughput FLAT at ~0.30 clones/s from
//    width 1 to width 8 while per-clone latency rises linearly. Width buys
//    latency and no throughput, so the honest number is the smallest one that
//    still keeps a background clone off a customer's create: 2.
//
// 2. NO ORDER. heavyGate woke every waiter on every release and let them race,
//    so a waiter could be passed over by an unbounded number of later arrivals.
//    That is where 21 minutes comes from — no single clone ever took 21 minutes.
//    Now waiters queue in arrival order and release hands the slot to the head of
//    the queue directly, so a waiter's wait is exactly (waiters ahead) x (service
//    time). The tail is a number.

import (
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func awaitGate(t *testing.T, msg string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal(msg)
		}
		time.Sleep(200 * time.Microsecond)
	}
}

// ── 1. arrival order ─────────────────────────────────────────────────────────

// The load-bearing property. Against the sync.Cond + Broadcast version this test
// fails within the first few rounds: every release woke all eight waiters, they
// re-tested `inUse >= cap` in whatever order the scheduler ran them, and the
// winner was arbitrary.
//
// A 1-wide gate on purpose: with cap>1 several waiters are admitted by one
// release and "order" stops being observable. cap=1 makes every hand-off a
// single, decidable event.
func TestWaitersAreServedInArrivalOrder(t *testing.T) {
	const waiters = 8
	for round := 0; round < 50; round++ {
		g := newHeavyGate(1, 0)
		g.acquire(false) // hold the only slot so everyone queues

		served := make(chan int, waiters)
		for i := 0; i < waiters; i++ {
			i := i
			go func() {
				g.acquire(false)
				served <- i
				g.release(false)
			}()
			// Arrival order is only defined if arrivals are ordered. Wait for
			// this waiter to be IN the queue before launching the next.
			awaitGate(t, "a waiter never reached the queue", func() bool {
				_, _, fgWaiting := g.stats()
				return fgWaiting == i+1
			})
		}

		g.release(false) // one release; the hand-off chain drains the queue
		for want := 0; want < waiters; want++ {
			select {
			case got := <-served:
				if got != want {
					t.Fatalf("round %d: the slot went to the waiter that arrived %dth while the one "+
						"that arrived %dth was still queued — a waiter can be passed over, and being "+
						"passed over without limit is how one create waited 21 minutes on a gate that "+
						"was running its full width the whole time", round, got, want)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("round %d: waiter %d never got a slot", round, want)
			}
		}
		// Each waiter signals `served` BEFORE it releases, so the instant the last
		// signal lands the slot can still be in use. Wait for that release rather
		// than reading the counters at once: read at once, 2 of 300 local runs and
		// one CI run failed here with inUse=1 — the gate was fine, the test raced it.
		awaitGate(t, fmt.Sprintf("round %d: gate not empty afterwards", round), func() bool {
			in, bg, fgw := g.stats()
			return in == 0 && bg == 0 && fgw == 0
		})
	}
}

// The tail is (waiters ahead of me) x (service time) and NOTHING else — stated
// as a POSITION rather than a duration, because a duration on a shared CI box
// proves nothing.
//
// At width w, waiters must be admitted in waves of w, in queue order: the first
// w, then the next w. A waiter's wait is therefore (its position / w) services
// and nothing else. Being overtaken is what makes a wait unbounded — the 03:00
// burst's 21-minute create sat behind an ever-refreshed set of LATER arrivals,
// not behind a long queue.
//
// Waves, and each admitted waiter HOLDS its slot until the test says otherwise,
// because "when was it granted" is only observable while it still holds the slot.
// Recording after release is racy in a way that has nothing to do with the gate:
// one granted goroutine can simply not be scheduled while the other slot cycles.
func TestTheTailIsBoundedByQueuePosition(t *testing.T) {
	const waiters = 12
	g := newHeavyGate(2, 1)
	for i := 0; i < g.cap; i++ {
		g.acquire(false)
	}

	granted := make(chan int, waiters)
	proceed := make(chan struct{})
	for i := 0; i < waiters; i++ {
		i := i
		go func() {
			g.acquire(false)
			granted <- i
			<-proceed // keep the slot until the wave is checked
			g.release(false)
		}()
		awaitGate(t, "a waiter never reached the queue", func() bool {
			_, _, fgWaiting := g.stats()
			return fgWaiting == i+1
		})
	}
	for i := 0; i < g.cap; i++ {
		g.release(false) // hand the test's own slots to the head of the queue
	}

	for wave := 0; wave*g.cap < waiters; wave++ {
		got := map[int]bool{}
		for k := 0; k < g.cap; k++ {
			select {
			case n := <-granted:
				got[n] = true
			case <-time.After(5 * time.Second):
				t.Fatalf("wave %d: only %d of %d slots were handed out", wave, k, g.cap)
			}
		}
		for k := 0; k < g.cap; k++ {
			if want := wave*g.cap + k; !got[want] {
				t.Fatalf("wave %d admitted %v on a %d-wide gate; the waiter that arrived %dth was "+
					"still queued and was overtaken. Nothing in the gate limits how many later "+
					"arrivals may overtake it, which is exactly how a create waited 21 minutes "+
					"inside a gate running its full width", wave, got, g.cap, want)
			}
		}
		for k := 0; k < g.cap; k++ {
			proceed <- struct{}{}
		}
	}
	awaitGate(t, "the gate did not empty", func() bool {
		in, bg, fgw := g.stats()
		return in == 0 && bg == 0 && fgw == 0
	})
}

// ── 2. fail fast ─────────────────────────────────────────────────────────────

func TestAWaiterFailsFastInsteadOfWaitingForEver(t *testing.T) {
	// A create that waits 21 minutes and succeeds is worse than an error at 60 s:
	// the customer's HTTP request left at 60.5-61.2 s either way, and only one of
	// the two lets them retry somewhere else.
	g := newHeavyGate(1, 0)
	g.acquire(false)

	t0 := time.Now()
	if g.acquireWithin(false, 50*time.Millisecond) {
		t.Fatal("acquireWithin returned a slot that was never free")
	}
	if el := time.Since(t0); el < 40*time.Millisecond {
		t.Fatalf("gave up after %v — it did not wait for the bound it was given", el)
	}
	if in, _, fgw := g.stats(); in != 1 || fgw != 0 {
		t.Fatalf("the expired waiter left inUse=%d fgWaiting=%d — it must remove itself from the "+
			"queue, or rule 2 blocks background work for ever on behalf of a caller that has gone", in, fgw)
	}
	g.release(false)
	if !g.acquireWithin(false, 2*time.Second) {
		t.Fatal("the gate never recovered from an expired waiter")
	}
	g.release(false)
}

// THE MUTANT: drop the `<-ch` fallback in acquireWithin's expiry branch and
// return false once the waiter finds itself no longer queued. That branch is
// reached exactly when release hands a slot over at the instant the timer fires.
// The slot is already COUNTED against that waiter, so returning false loses it,
// and on a gate this narrow one lost slot is permanent: inUse never returns to
// zero and the host stops reflinking for the lifetime of the agent.
//
// It has to be hammered rather than staged. A single scripted round almost never
// lands in the window — the timer usually fires first, the waiter dequeues
// itself, and release finds an empty queue. 24 workers x 400 sub-millisecond
// acquisitions on a 1-wide gate puts thousands of expiries and hand-offs on top
// of each other; the mutant is killed by the final accounting, not by timing.
func TestAnExpiringWaiterNeverLeaksASlot(t *testing.T) {
	g := newHeavyGate(1, 0)
	const workers, iters = 24, 400
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			r := rand.New(rand.NewSource(seed))
			for i := 0; i < iters; i++ {
				// 1+ deliberately: maxWait <= 0 means "wait for ever" (what
				// acquire() passes), and an accidental zero here would hang the
				// suite instead of reporting the leak.
				if g.acquireWithin(false, time.Duration(1+r.Intn(300))*time.Microsecond) {
					g.release(false)
				}
			}
		}(int64(w))
	}
	wg.Wait()
	if in, bg, fgw := g.stats(); in != 0 || bg != 0 || fgw != 0 {
		t.Fatalf("after %d acquisitions the gate holds inUse=%d bgInUse=%d fgWaiting=%d — an expiry "+
			"raced a hand-off and the slot (or the queue entry) was dropped. A slot lost here is lost "+
			"for ever: the host's reflink width ratchets down to zero and every spawn on it blocks.",
			workers*iters, in, bg, fgw)
	}
}

// RULE 2 AS AN INVARIANT OF free(), not as a scenario.
//
// Direct hand-off made rule 2 unreachable through the public path — handOff
// drains the foreground queue FIRST, so whenever fgQ is non-empty inUse has
// already been pushed to cap and no background caller can reach the fast path
// anyway. Which means the behavioural test above (a queued create beating a
// backup to a freed slot) passes with `len(g.fgQ) == 0` deleted, and a guard
// that cannot fail is not a guard.
//
// So pin it where it lives. The term is what protects background from being
// admitted ahead of a waiting user if hand-off order is ever changed — and
// hand-off order is a two-line edit.
func TestRule2IsStillAnInvariantOfTheGate(t *testing.T) {
	g := newHeavyGate(2, 1)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.inUse = 1 // a slot is genuinely free
	g.fgQ = append(g.fgQ, make(chan struct{}))
	if g.free(true) {
		t.Fatal("background may take a free slot while a foreground op is queued for one — rule 2 is " +
			"gone. Today handOff's ordering hides that; the day someone hands background out first, " +
			"a create queues behind a 490-second staging clone again")
	}
	g.fgQ = nil
	if !g.free(true) {
		t.Fatal("background cannot take a free slot even with nothing queued — the gate is stuck shut")
	}
}

// ── 3. the aggregate, on the real gate ───────────────────────────────────────

// Rule 1 on the gate that now matters most: background may never hold every
// slot, so a create's reflink never queues behind a stop-snap staging clone —
// measured on ams-3 over 24 h at p50 42,073 ms and p90 125,552 ms of WORK.
func TestABackgroundReflinkCanNeverHoldEveryReflinkSlot(t *testing.T) {
	if reflinkGate.bgCap >= reflinkGate.cap {
		t.Fatalf("background may hold %d of %d reflink slots — one 490-second staging clone and one "+
			"backup would then own the disk, and a customer's create would wait them both out",
			reflinkGate.bgCap, reflinkGate.cap)
	}
}

// The customer-facing half of rule 2, exercised on the REAL gate: a freed
// reflink slot goes to the queued create, never to a background reflink waiting
// beside it. This is the behaviour the 03:00 window lacked — six backup reflinks
// of 97-201 s each started while creates were queued and completing at zero per
// second, because the backup sat on a private semaphore that could not see them.
//
// It proves hand-off ORDER, not the `len(fgQ) == 0` term; that term is
// unreachable from here and is pinned directly in TestRule2IsStillAnInvariant
// above. Both are needed, and neither kills the other's mutant.
func TestAQueuedCreateStopsTheNextBackgroundReflink(t *testing.T) {
	for round := 0; round < 200; round++ {
		for i := 0; i < reflinkGate.cap; i++ {
			reflinkGate.acquire(false)
		}
		gotFg := make(chan struct{})
		go func() { reflinkGate.acquire(false); close(gotFg) }()
		awaitGate(t, "the queued create never registered as waiting", func() bool {
			_, _, fgWaiting := reflinkGate.stats()
			return fgWaiting > 0
		})

		gotBg := make(chan struct{}, reflinkGate.bgCap)
		for i := 0; i < reflinkGate.bgCap; i++ {
			go func() { reflinkGate.acquire(true); gotBg <- struct{}{} }()
		}
		time.Sleep(time.Millisecond) // let them reach the wait

		reflinkGate.release(false) // free exactly one slot
		select {
		case <-gotFg:
		case <-time.After(3 * time.Second):
			t.Fatalf("round %d: the freed reflink slot did not go to the waiting create", round)
		}
		if n := len(gotBg); n != 0 {
			t.Fatalf("round %d: %d background reflink(s) started while a create was queued for the "+
				"disk — this is what the private backupPauseGate allowed and what produced 97-201 s "+
				"backup reflinks beside creates completing at zero per second", round, n)
		}

		for i := 0; i < reflinkGate.cap; i++ {
			reflinkGate.release(false)
		}
		for i := 0; i < reflinkGate.bgCap; i++ {
			select {
			case <-gotBg:
			case <-time.After(3 * time.Second):
				t.Fatalf("round %d: a background reflink never got a slot once the burst drained — "+
					"it must queue, not starve", round)
			}
		}
		for i := 0; i < reflinkGate.bgCap; i++ {
			reflinkGate.release(true)
		}
		if in, bg, fgw := reflinkGate.stats(); in != 0 || bg != 0 || fgw != 0 {
			t.Fatalf("round %d: reflinkGate not restored: inUse=%d bgInUse=%d fgWaiting=%d", round, in, bg, fgw)
		}
	}
}

// ── 4. the budget, machine-checked ───────────────────────────────────────────

var reflinkBudgetRe = regexp.MustCompile(
	`reflinkGate\((\d+)\), and nothing else: total concurrent reflinks = (\d+)`)

// stormbudget_test.go exists because the NIC budget's prose went stale twice and
// the second time it drove a wrong diagnosis. This change adds a second stated
// number, so it gets the same treatment on day one instead of after the incident.
func TestStatedReflinkBudgetMatchesTheGate(t *testing.T) {
	b, err := os.ReadFile("buildio.go")
	if err != nil {
		t.Fatal(err)
	}
	var flat strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "//") {
			continue
		}
		flat.WriteString(strings.TrimSpace(strings.TrimPrefix(s, "//")))
		flat.WriteByte(' ')
	}
	found := reflinkBudgetRe.FindAllStringSubmatch(flat.String(), -1)
	if len(found) == 0 {
		t.Fatal("the aggregate reflink budget is no longer stated in buildio.go — it is the " +
			"justification for the gate's width and for every call site funnelling into it; restate it, do not delete it")
	}
	for _, m := range found {
		stated, _ := strconv.Atoi(m[1])
		total, _ := strconv.Atoi(m[2])
		if stated != reflinkGate.cap {
			t.Errorf("prose says reflinkGate(%d), the host really admits %d", stated, reflinkGate.cap)
		}
		if total != reflinkGate.cap {
			t.Errorf("prose states a total of %d concurrent reflinks, the host really allows %d — "+
				"the gate was retuned without restating the measurement that sized it", total, reflinkGate.cap)
		}
	}
	// The per-class gates must NOT have been widened to pay for this. Every one
	// of these numbers is load-bearing somewhere else in this package.
	for _, c := range []struct {
		name string
		got  int
		want int
	}{
		{"cloneGate", cloneGate.cap, 4},
		{"backupPauseGate", cap(backupPauseGate), 1},
		{"archiveGate", cap(archiveGate), 4}, // widened 2026-09-24 for backup throughput, not for reflinks
		{"heavyOpsGate", heavyOpsGate.cap, 2},
		// buildGate's width follows the host since 2026-10-18 (buildSlotsFor), for
		// build throughput, not for reflinks: no build path reflinks. Its floor
		// and ceiling are the numbers that cannot drift unnoticed.
		{"buildSlotFloor", buildSlotFloor, 2},
		{"buildSlotCeiling", buildSlotCeiling, 8},
	} {
		if c.got != c.want {
			t.Errorf("%s is %d, was %d — the aggregate reflink bound was supposed to sit UNDER the "+
				"per-class gates, not replace or widen them", c.name, c.got, c.want)
		}
	}
}

// ── 5. nobody reflinks behind the gate's back ────────────────────────────────

// THE MUTANT THIS KILLS is the one that created the bug in the first place: a
// call site that shells out to cp itself. Five of the ten did, and each was
// individually reasonable — sandbox.snapshot, both arms of restore/clone, the
// warm-template capture, the same-box transfer. An aggregate that any call site
// can opt out of is not an aggregate.
func TestEveryReflinkGoesThroughTheAggregateBound(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	sites := 0
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		src := string(b)
		for i := 0; i < len(src); {
			k := strings.Index(src[i:], `"--reflink`)
			if k < 0 {
				break
			}
			at := i + k
			i = at + 1
			// Walk back over the argv to whichever call opened it. 300 chars
			// comfortably spans the longest of these (the three-argument
			// stop-snap staging clone).
			from := at - 300
			if from < 0 {
				from = 0
			}
			before := src[from:at]
			if strings.LastIndex(before, "runReflink(") < strings.LastIndex(before, "exec.Command(") {
				t.Errorf("%s: a reflink at offset %d is issued by exec.Command directly. It is "+
					"outside reflinkGate, so it is outside the host's only bound on the one XFS every "+
					"clone here mutates — this is exactly the shape of the 2026-08-14 defect", f, at)
			}
			sites++
		}
	}
	// A guard that finds nothing passes for ever. There were ten.
	if sites < 10 {
		t.Fatalf("only %d reflink site(s) found — this guard has gone blind (it was written against 10); "+
			"if sites were genuinely removed, restate the number", sites)
	}
}

// The diagnostic is how the 62-735 s reflinks of 2026-08-11 were found at all,
// and a bound with no diagnostic just moves the mystery. runReflink must print
// contention, and it must print the queue and the work SEPARATELY — conflating
// them is what made one filesystem doing steady work look like a filesystem
// doing 580x more of it.
func TestContentionStaysGreppable(t *testing.T) {
	b, err := os.ReadFile("buildio.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	if !strings.Contains(src, "func runReflink(") {
		t.Fatal("runReflink is gone — every reflink on this host is unbounded again")
	}
	// The gate, the timing and the contention log live in runReflinkAdmitted;
	// runReflink is the nil-hook delegate every other caller uses. Reading the
	// delegate would find no log and report a regression that is not one.
	i := strings.Index(src, "func runReflinkAdmitted(")
	if i < 0 {
		t.Fatal("runReflinkAdmitted is gone — the gated implementation has moved or split, and a " +
			"second implementation is how a reflink path escapes the host-wide bound")
	}
	body := src[i:]
	if j := strings.Index(body, "\nfunc "); j > 0 {
		body = body[:j]
	}
	for _, want := range []string{"reflink contention", "queued %dms", "worked %dms"} {
		if !strings.Contains(body, want) {
			t.Fatalf("runReflinkAdmitted no longer logs %q — contention must stay greppable on the "+
				"host, split into the wait and the work", want)
		}
	}
	// Exactly one gated implementation: runReflink must DELEGATE, not acquire a
	// slot of its own. Two acquire sites is two budgets pretending to be one.
	dele := src[strings.Index(src, "func runReflink("):strings.Index(src, "func runReflinkAdmitted(")]
	if !strings.Contains(dele, "runReflinkAdmitted(what, background, nil, argv...)") {
		t.Fatal("runReflink no longer delegates to runReflinkAdmitted — the host-wide reflink bound " +
			"now has two implementations that can drift apart")
	}
	if strings.Contains(dele, "reflinkGate.acquire") {
		t.Fatal("runReflink acquires a reflink slot of its own — the bound is no longer one budget")
	}
	if !strings.Contains(body, "reflinkSlowQueueMs") {
		t.Fatal("the contention log fires on something other than the measured queue threshold")
	}
	if reflinkSlowQueueMs >= int64(reflinkMaxWait/time.Millisecond) {
		t.Fatalf("the contention threshold (%d ms) is not below the refusal bound (%v) — the log "+
			"would never fire before the refusal did, so the approach to saturation would be invisible",
			reflinkSlowQueueMs, reflinkMaxWait)
	}
}

// ── 4. the deadline is per CLASS, and the refusal says which one bound ───────

// The foreground deadline is derived from the foreground queue; applying it to
// background work refuses ops that were never going to be admitted in time.
//
// bgCap is 1, so background serializes behind ONE slot shared by five callers
// (stop-snap, warm-capture, backup, transfer, the backup fsck). Measured on
// ams-3 over 24 h the WORK alone is p90 125,552 ms. A background waiter behind a
// single p90 predecessor already exceeds 60 s; behind the full set it exceeds
// four of them. Prod 2026-09-07 refused a warm-capture at 60 s with a slot free
// and nothing queued, and the template.snapshot it failed took a customer's
// paused sandbox with it.
func TestTheBackgroundDeadlineCoversTheMeasuredBackgroundQueue(t *testing.T) {
	const measuredBgP90 = 125552 * time.Millisecond
	if reflinkBgMaxWait <= reflinkMaxWait {
		t.Fatalf("background waits %v, no longer than the %v foreground deadline — the foreground "+
			"derivation (4 clones deep at 4.4 s) is back on a path that queues behind 490-second "+
			"staging clones", reflinkBgMaxWait, reflinkMaxWait)
	}
	if want := 4 * measuredBgP90; reflinkBgMaxWait < want {
		t.Fatalf("background deadline %v is under %v — four p90 background reflinks (%v each), which "+
			"is the queue one waiter can actually sit behind at bgCap=%d",
			reflinkBgMaxWait, want, measuredBgP90, reflinkGate.bgCap)
	}
	// The ceiling: a refusal must still arrive inside sandbox.create's 2400 s
	// visibility timeout, or the wait outlives the caller that would read it.
	if reflinkBgMaxWait >= 2400*time.Second {
		t.Fatalf("background deadline %v is at or past the 2400 s host-command visibility timeout — "+
			"the wait would outlive the command it is blocking", reflinkBgMaxWait)
	}
	if reflinkSlowQueueMs >= int64(reflinkBgMaxWait/time.Millisecond) {
		t.Fatalf("the contention log (%d ms) does not fire before the background refusal (%v), so the "+
			"approach to saturation stays invisible on exactly the path that hit it",
			reflinkSlowQueueMs, reflinkBgMaxWait)
	}
}

// runReflinkAdmitted must pick the deadline from the CLASS. One constant for
// both is the bug this pair of numbers exists to prevent.
func TestTheReflinkDeadlineIsChosenByClass(t *testing.T) {
	b, err := os.ReadFile("buildio.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	i := strings.Index(src, "func runReflinkAdmitted(")
	if i < 0 {
		t.Fatal("runReflinkAdmitted is gone")
	}
	body := src[i:]
	if j := strings.Index(body, "\nfunc "); j > 0 {
		body = body[:j]
	}
	if !strings.Contains(body, "reflinkBgMaxWait") {
		t.Fatal("runReflinkAdmitted no longer reaches for the background deadline — background work " +
			"is back on the foreground number, which is what refused the 2026-09-07 warm-capture")
	}
	if !strings.Contains(body, "acquireWithin(background, wait)") {
		t.Fatal("the acquire no longer takes the class-selected deadline")
	}
}

// The refusal must not tell an operator to drain a host that had a free slot.
//
// Both branches are reachable in production and they have OPPOSITE actions:
// saturation means send work elsewhere, the reservation means look at what is
// holding the one background slot here. The old message only ever said the
// first, and said it on 2026-09-07 with 1 of 2 slots in use.
func TestTheRefusalDistinguishesReservationFromSaturation(t *testing.T) {
	// The exact prod shape: a slot free, nothing queued in front, refused anyway.
	reservation := reflinkBusyErr("warm-capture sbx_x", reflinkBgMaxWait, 1, 1, 0).Error()
	if !errors.Is(reflinkBusyErr("x", time.Second, 1, 1, 0), errReflinkBusy) {
		t.Fatal("the refusal no longer wraps errReflinkBusy — callers cannot tell a saturated disk " +
			"from a filesystem that cannot reflink at all")
	}
	if strings.Contains(reservation, "retry elsewhere") {
		t.Fatalf("a refusal with a FREE slot still says 'retry elsewhere' — draining a healthy host "+
			"is the action that message buys:\n%s", reservation)
	}
	if strings.Contains(reservation, "it is saturated") {
		t.Fatalf("a refusal with a free slot still calls the disk saturated:\n%s", reservation)
	}
	if !strings.Contains(reservation, "RESERVATION") {
		t.Fatalf("the refusal does not name the background reservation as the cause:\n%s", reservation)
	}

	// ...and a genuinely full disk must still say so, or the fix has traded one
	// wrong diagnosis for another.
	saturated := reflinkBusyErr("spawn sbx_y", reflinkMaxWait, reflinkGate.cap, 0, 3).Error()
	if !strings.Contains(saturated, "retry elsewhere") {
		t.Fatalf("a refusal with every slot in use no longer says the disk is saturated:\n%s", saturated)
	}
	if strings.Contains(saturated, "RESERVATION") {
		t.Fatalf("a saturated disk is reported as a reservation problem:\n%s", saturated)
	}
}
