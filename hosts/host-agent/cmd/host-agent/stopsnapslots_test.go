package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestStopSnapSlotSmallGuestNeverWaits(t *testing.T) {
	slots := make(chan struct{}, 1)
	slots <- struct{}{} // the only slot is taken
	t0 := time.Now()
	release := acquireStopSnapSlot("sbx_small", 4096, slots, 8192, time.Second)
	release()
	if time.Since(t0) > 100*time.Millisecond {
		t.Fatalf("a 4 GiB guest waited %s for a big-guest slot", time.Since(t0))
	}
	if len(slots) != 1 {
		t.Fatalf("a small guest's release freed a slot it never took (len %d)", len(slots))
	}
}

func TestStopSnapSlotBoundsBigGuests(t *testing.T) {
	slots := make(chan struct{}, 2)
	r1 := acquireStopSnapSlot("sbx_a", 12288, slots, 8192, time.Second)
	r2 := acquireStopSnapSlot("sbx_b", 12288, slots, 8192, time.Second)
	got := make(chan time.Time, 1)
	go func() {
		r3 := acquireStopSnapSlot("sbx_c", 12288, slots, 8192, 5*time.Second)
		got <- time.Now()
		r3()
	}()
	select {
	case <-got:
		t.Fatal("a third big snapshot started while two held both slots")
	case <-time.After(150 * time.Millisecond):
	}
	freed := time.Now()
	r1()
	select {
	case at := <-got:
		if at.Before(freed) {
			t.Fatal("the third snapshot started before a slot was released")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the third snapshot did not start after a slot was released")
	}
	r2()
	r1() // a second release is a no-op, not a second slot
	time.Sleep(20 * time.Millisecond)
	if len(slots) != 0 {
		t.Fatalf("slots not all given back: %d held", len(slots))
	}
}

func TestStopSnapSlotWaitIsBounded(t *testing.T) {
	slots := make(chan struct{}, 1)
	slots <- struct{}{}
	t0 := time.Now()
	release := acquireStopSnapSlot("sbx_late", 16384, slots, 8192, 80*time.Millisecond)
	if w := time.Since(t0); w < 70*time.Millisecond || w > time.Second {
		t.Fatalf("waited %s, want about the 80ms bound", w)
	}
	release() // went ahead without a slot: releasing must not take one away
	if len(slots) != 1 {
		t.Fatalf("a slotless stop released a slot it never held (len %d)", len(slots))
	}
}

func TestStopSnapSlotGateOff(t *testing.T) {
	release := acquireStopSnapSlot("sbx_off", 65536, make(chan struct{}), 8192, time.Hour)
	release()
}

// The slot is taken before the guest is frozen (a waiting stop leaves its VM
// running) and given back as soon as the snapshot call returns.
func TestPauseAndSaveTakesTheSlotAroundTheSnapshotOnly(t *testing.T) {
	b, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	start := strings.Index(src, "func pauseAndSave(")
	if start < 0 {
		t.Fatal("pauseAndSave not found")
	}
	body := src[start:]
	at := func(needle string) int {
		i := strings.Index(body, needle)
		if i < 0 {
			t.Fatalf("pauseAndSave lost %q", needle)
		}
		return i
	}
	acquire := at("acquireStopSnapSlot(sandboxID, v.ramMb")
	freeze := at("freezeGuestForStopSnapshot(sandboxID)")
	pause := at(`chRemote(30*time.Second, "pause")`)
	snap := at(`chRemote(180*time.Second, "snapshot"`)
	release := at("releaseSnapSlot()\n\tif err != nil {")
	if !(acquire < freeze && freeze < pause && pause < snap && snap < release) {
		t.Fatalf("order wrong: acquire %d freeze %d pause %d snapshot %d release %d", acquire, freeze, pause, snap, release)
	}
	wedged := body[at(`"the snapshot failed and the VM could not be resumed (VMM wedged)"`):]
	if i := strings.Index(wedged, `timing.mode = "disk_only"`); i < 0 || i > strings.Index(wedged, "return nil") {
		t.Fatal("a wedged snapshot's stop must report mode disk_only in [stop-timing]")
	}
}
