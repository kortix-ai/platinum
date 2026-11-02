package s3

import (
	"testing"
	"time"
)

func TestPutTailHedgeAfter(t *testing.T) {
	tail := NewPutTail()
	const mib = 1 << 20
	if got, want := tail.HedgeAfter(mib), tailCeil(mib); got != want {
		t.Fatalf("no samples: %s, want the ceiling %s", got, want)
	}
	for i := 0; i < 100; i++ {
		d := 100 * time.Millisecond
		if i == 99 {
			d = 5 * time.Second // one straggler does not move p99
		}
		tail.Observe(mib, d)
	}
	for i := 0; i < 100; i++ {
		tail.Observe(mib, 400*time.Millisecond)
	}
	if got, want := tail.HedgeAfter(mib), 800*time.Millisecond; got != want {
		t.Fatalf("p99 400ms: %s, want %s", got, want)
	}
	// Other sizes keep their own profile.
	if got, want := tail.HedgeAfter(64<<20), tailCeil(64<<20); got != want {
		t.Fatalf("64 MiB with no samples: %s, want %s", got, want)
	}
	fast := NewPutTail()
	for i := 0; i < 64; i++ {
		fast.Observe(mib, time.Millisecond)
	}
	if got, want := fast.HedgeAfter(mib), tailFloor(mib); got != want {
		t.Fatalf("fast PUTs: %s, want the floor %s", got, want)
	}
	slow := NewPutTail()
	for i := 0; i < 64; i++ {
		slow.Observe(mib, time.Minute)
	}
	if got, want := slow.HedgeAfter(mib), tailCeil(mib); got != want {
		t.Fatalf("slow PUTs: %s, want the ceiling %s", got, want)
	}
}

func TestPutTailBudget(t *testing.T) {
	tail := NewPutTail()
	clock := time.Unix(1e9, 0)
	tail.now = func() time.Time { return clock }
	spent := 0
	for i := 0; i < 1000; i++ {
		tail.Started()
		if tail.Spend() {
			spent++
		}
	}
	if max := tailBurst + int(1000*hedgeBudget); spent > max || spent < max-1 {
		t.Fatalf("spent %d twins over 1000 PUTs, want about %d", spent, max)
	}
	// The savings are capped: a long quiet stretch does not bank a storm.
	for i := 0; i < 10000; i++ {
		tail.Started()
	}
	spent = 0
	for tail.Spend() {
		spent++
	}
	if spent != tailBurst {
		t.Fatalf("spent %d after a quiet stretch, want the burst %d", spent, tailBurst)
	}
	// With no PUT left to start (the end of a save), time refills it.
	if tail.Spend() {
		t.Fatal("spent a twin from an empty budget")
	}
	clock = clock.Add(time.Second)
	if !tail.Spend() || tail.Spend() {
		t.Fatalf("one second refills %v twin(s), want exactly 1", tailRefill)
	}
	clock = clock.Add(time.Hour)
	spent = 0
	for tail.Spend() {
		spent++
	}
	if spent != tailBurst {
		t.Fatalf("spent %d after an idle hour, want the burst %d", spent, tailBurst)
	}
}
