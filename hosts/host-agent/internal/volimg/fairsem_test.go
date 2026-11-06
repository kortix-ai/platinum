package volimg

import (
	"context"
	"sync"
	"testing"
	"time"
)

// One mount's big commit must not hold another mount's one-block commit
// behind it: freed slots go round-robin across lanes with waiters.
func TestFairSemServesLanesRoundRobin(t *testing.T) {
	s := newFairSem(1)
	ctx := context.Background()
	if err := s.acquire(ctx); err != nil { // the slot is busy
		t.Fatal(err)
	}
	var mu sync.Mutex
	var order []string
	var wg sync.WaitGroup
	start := func(lane string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.acquire(WithLane(ctx, lane)); err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			order = append(order, lane)
			mu.Unlock()
			s.release(ctx)
		}()
	}
	waitQueued := func(n int) {
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			s.mu.Lock()
			q := 0
			for _, l := range s.queues {
				q += len(l)
			}
			s.mu.Unlock()
			if q == n {
				return
			}
		}
		t.Fatalf("waiters never queued")
	}
	// Ten requests of the big commit queue first, then one of the small one.
	for i := 0; i < 10; i++ {
		start("big")
		waitQueued(i + 1)
	}
	start("small")
	waitQueued(11)
	s.release(ctx)
	wg.Wait()
	pos := -1
	for i, l := range order {
		if l == "small" {
			pos = i
		}
	}
	if pos < 0 || pos > 1 {
		t.Fatalf("the small lane was served at %d of %v", pos, order)
	}
}

// A waiter that gives up leaves no slot behind, granted or not, and a lowered
// limit holds new requests back until it is raised.
func TestFairSemCancelAndLimit(t *testing.T) {
	s := newFairSem(2)
	s.setLimit(1)
	if err := s.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := s.acquire(ctx); err == nil {
		t.Fatal("acquired past the limit")
	}
	s.setLimit(2)
	if err := s.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.release(ctx)
	s.release(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inflight != 0 || len(s.ring) != 0 || len(s.queues) != 0 {
		t.Fatalf("leaked: inflight=%d ring=%v queues=%v", s.inflight, s.ring, s.queues)
	}
}

// A lowered share (a snapshot upload running) or a store full of commits
// must not starve a guest's cold read: demand lanes keep a reserve above
// the limit that nothing else can take.
func TestDemandLanesKeepAReserve(t *testing.T) {
	s := newFairSem(8)
	s.setLimit(2)
	ctx := context.Background()
	commit := WithLane(ctx, "c/m")
	for i := 0; i < 2; i++ {
		if err := s.acquire(commit); err != nil {
			t.Fatal(err)
		}
	}
	got := make(chan struct{})
	go func() {
		if err := s.acquire(commit); err == nil {
			close(got)
		}
	}()
	demand := WithLane(ctx, DemandLanePrefix+"m")
	for i := 0; i < s.reserve; i++ {
		done := make(chan error, 1)
		go func() { done <- s.acquire(demand) }()
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("demand read %d waited behind the limit", i)
		}
	}
	select {
	case <-got:
		t.Fatal("a commit took a reserved slot")
	case <-time.After(50 * time.Millisecond):
	}
	// A slot freed while a commit waits and the reserve is full goes to the
	// commit once the store is under its limit again.
	for i := 0; i < s.reserve; i++ {
		s.release(demand)
	}
	s.release(commit)
	select {
	case <-got:
	case <-time.After(2 * time.Second):
		t.Fatal("the waiting commit never got a slot")
	}
}

// A hedge is optional: it takes a slot only when the store has room to
// spare, never while anything waits or the share is lowered.
func TestHedgesOnlyUseSpareSlots(t *testing.T) {
	s := newFairSem(8)
	if !s.tryAcquireSpare() {
		t.Fatal("no hedge on an idle store")
	}
	s.releaseHedge()
	for i := 0; i < 6; i++ {
		_ = s.acquire(context.Background())
	}
	if s.tryAcquireSpare() {
		t.Fatal("hedge with three quarters of the slots in use")
	}
	for i := 0; i < 6; i++ {
		s.release(context.Background())
	}
	s.setLimit(4)
	if s.tryAcquireSpare() {
		t.Fatal("hedge while the share is lowered")
	}
}

// A flood of prefetch (background lanes) holds at most an eighth of the
// store, and a cold read arriving behind it is granted at once.
func TestBackgroundFloodDoesNotStarveDemand(t *testing.T) {
	s := newFairSem(64)
	ctx := context.Background()
	bg := WithLane(ctx, "pw/vol")
	// One commit in flight is the foreground work the cap protects.
	if err := s.acquire(WithLane(ctx, "c/first")); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 500; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.acquire(bg); err != nil {
				return
			}
			<-stop
			s.release(bg)
		}()
	}
	waitFor := func(cond func() bool, what string) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			s.mu.Lock()
			ok := cond()
			s.mu.Unlock()
			if ok {
				return
			}
		}
		t.Fatalf("never reached: %s", what)
	}
	waitFor(func() bool { return s.classIn[classBackground] == s.bgCap() }, "background at its cap")
	time.Sleep(30 * time.Millisecond)
	s.mu.Lock()
	if got := s.classIn[classBackground]; got != 8 {
		s.mu.Unlock()
		t.Fatalf("background holds %d slots, want 8 of 64", got)
	}
	s.mu.Unlock()
	// 55 slots are free for demand and commit: take all of them.
	granted := make(chan string, 64)
	for i := 0; i < 55; i++ {
		lane := DemandLanePrefix + "m"
		if i%2 == 1 {
			lane = "c/m"
		}
		go func() {
			if err := s.acquire(WithLane(ctx, lane)); err == nil {
				granted <- lane
			}
		}()
	}
	for i := 0; i < 55; i++ {
		select {
		case <-granted:
		case <-time.After(2 * time.Second):
			t.Fatalf("only %d of 55 demand and commit requests got a slot behind the background flood", i)
		}
	}
	close(stop)
	wg.Wait()
}

// With commits saturating the store, a waiting background lane is still
// served (every bgEvery-th grant), and a commit is never held by background
// past the floor kept for it.
func TestBackgroundIsSlowedNotStarved(t *testing.T) {
	s := newFairSem(8)
	ctx := context.Background()
	commit := WithLane(ctx, "c/m")
	bg := WithLane(ctx, "pw/v")
	for i := 0; i < 8; i++ {
		if err := s.acquire(commit); err != nil {
			t.Fatal(err)
		}
	}
	bgGot := make(chan struct{}, 1)
	go func() {
		if s.acquire(bg) == nil {
			bgGot <- struct{}{}
		}
	}()
	for i := 0; i < 20; i++ {
		go func() { _ = s.acquire(commit) }()
	}
	time.Sleep(20 * time.Millisecond)
	for i := 0; i < 20; i++ {
		s.release(commit)
		time.Sleep(time.Millisecond)
	}
	select {
	case <-bgGot:
	case <-time.After(2 * time.Second):
		t.Fatal("background never got a slot under a commit flood")
	}
}

// Background cannot take the slots kept for commits: with the floor unmet,
// the last quarter of the store stays free for a save.
func TestBackgroundLeavesTheCommitFloor(t *testing.T) {
	s := newFairSem(64)
	ctx := context.Background()
	s.setLimit(64)
	// Take background up to its cap and other commit work to leave only the
	// floor (16) free: 64 - 8 bg - 40 commit = 16.
	for i := 0; i < 40; i++ {
		_ = s.acquire(WithLane(ctx, "c/x"))
	}
	for i := 0; i < 8; i++ {
		if err := s.acquire(WithLane(ctx, "pw/v")); err != nil {
			t.Fatal(err)
		}
	}
	s.mu.Lock()
	ok := s.eligible("pw/v")
	s.mu.Unlock()
	if ok {
		t.Fatal("background was eligible past its cap")
	}
	// Free some background; with commit holding 40 the floor of 16 is met,
	// so background may refill to its cap but no further.
	s.release(WithLane(ctx, "pw/v"))
	s.mu.Lock()
	ok = s.eligible("pw/v")
	s.mu.Unlock()
	if !ok {
		t.Fatal("background not eligible under its cap with the commit floor met")
	}
	// A commit still gets a slot at once.
	done := make(chan error, 1)
	go func() { done <- s.acquire(WithLane(ctx, "c/y")) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("commit waited behind background")
	}
}

// On an idle store background may use every slot; once a commit or a cold
// read arrives it is held to its cap and takes no new slot past it.
func TestBackgroundUsesIdleStore(t *testing.T) {
	s := newFairSem(64)
	ctx := context.Background()
	bg := WithLane(ctx, "pw/v")
	for i := 0; i < 64; i++ {
		if err := s.acquire(bg); err != nil {
			t.Fatal(err)
		}
	}
	s.mu.Lock()
	if got := s.classIn[classBackground]; got != 64 {
		s.mu.Unlock()
		t.Fatalf("idle background holds %d slots, want 64", got)
	}
	s.mu.Unlock()
	// A cold read gets in at once through the reserve.
	if err := s.acquire(WithLane(ctx, DemandLanePrefix+"m")); err != nil {
		t.Fatal(err)
	}
	// A commit waits for background to drain below the cap, then is served
	// ahead of further background.
	done := make(chan error, 1)
	go func() { done <- s.acquire(WithLane(ctx, "c/y")) }()
	bgMore := make(chan error, 1)
	go func() { bgMore <- s.acquire(bg) }()
	time.Sleep(20 * time.Millisecond)
	s.release(bg)
	s.release(bg)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("commit not served ahead of waiting background")
	}
	select {
	case <-bgMore:
		t.Fatal("background took a slot past its cap with foreground work present")
	case <-time.After(30 * time.Millisecond):
	}
}

// The lanes vold names map to the classes the store serves them by.
func TestLaneClasses(t *testing.T) {
	for lane, want := range map[string]int{
		DemandLanePrefix + "m": classDemand,
		"pw/v":                 classBackground,
		"pf/v":                 classBackground,
		"c/m":                  classCommit,
		"":                     classCommit,
	} {
		if got := classOf(lane); got != want {
			t.Errorf("lane %q is class %d, want %d", lane, got, want)
		}
	}
}
