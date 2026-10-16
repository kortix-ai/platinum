package main

import (
	"reflect"
	"sync"
	"testing"
)

func resetWedged(t *testing.T, alive map[int]bool) {
	t.Helper()
	wedgedVMMs = sync.Map{}
	prev := pidAlive
	pidAlive = func(pid int) bool { return alive[pid] }
	t.Cleanup(func() { pidAlive = prev; wedgedVMMs = sync.Map{} })
}

// The prod failure: a VMM survives SIGKILL and the CP never hears about it, so
// every /start of that box is sent back to the one host that cannot run it.
func TestASurvivorIsReportedUntilItsPidsAreGone(t *testing.T) {
	alive := map[int]bool{4242: true}
	resetWedged(t, alive)

	holdGuestIPForSurvivingCH("sbx_wedged1", "10.42.1.9", []int{4242}, "teardown")
	if got := wedgedSandboxIDs(); !reflect.DeepEqual(got, []string{"sbx_wedged1"}) {
		t.Fatalf("a live survivor must be reported, got %v", got)
	}
	// Still reported on the next beat: the report is a state, not an event.
	if got := wedgedSandboxIDs(); len(got) != 1 {
		t.Fatalf("the survivor vanished from the second beat: %v", got)
	}
	// The VMM finally exits (a reboot): the next beat drops it, so the CP clears it.
	alive[4242] = false
	if got := wedgedSandboxIDs(); len(got) != 0 {
		t.Fatalf("a survivor whose pids are all gone must be dropped, got %v", got)
	}
}

func TestOnlyAllPidsGoneClearsAWedgedSandbox(t *testing.T) {
	alive := map[int]bool{1: true, 2: true}
	resetWedged(t, alive)
	noteWedgedVMM("sbx_a", []int{1}, "stale reap")
	noteWedgedVMM("sbx_a", []int{2}, "force-kill") // a later path finds a second survivor
	alive[1] = false
	if got := wedgedSandboxIDs(); !reflect.DeepEqual(got, []string{"sbx_a"}) {
		t.Fatalf("one pid still alive keeps the sandbox wedged, got %v", got)
	}
	alive[2] = false
	if got := wedgedSandboxIDs(); len(got) != 0 {
		t.Fatalf("got %v after every pid exited", got)
	}
}

// Empty must still serialise as [] (not null/absent): the CP's heartbeat handler
// treats an absent field as "agent too old to report" and keeps the last value,
// but an empty list as "nothing is wedged" and clears it.
func TestTheReportIsAnEmptyListNotNil(t *testing.T) {
	resetWedged(t, map[int]bool{})
	got := wedgedSandboxIDs()
	if got == nil || len(got) != 0 {
		t.Fatalf("want a non-nil empty list, got %#v", got)
	}
}

func TestTheReportIsSortedAndCapped(t *testing.T) {
	alive := map[int]bool{}
	resetWedged(t, alive)
	for i := 0; i < wedgedReportCap+20; i++ {
		alive[1000+i] = true
		noteWedgedVMM("sbx_"+string(rune('a'+i%26))+string(rune('a'+i/26)), []int{1000 + i}, "t")
	}
	got := wedgedSandboxIDs()
	if len(got) != wedgedReportCap {
		t.Fatalf("want the cap %d, got %d", wedgedReportCap, len(got))
	}
	for i := 1; i < len(got); i++ {
		if got[i-1] > got[i] {
			t.Fatalf("not sorted at %d: %q > %q", i, got[i-1], got[i])
		}
	}
}

func TestNoteIgnoresEmptyInput(t *testing.T) {
	resetWedged(t, map[int]bool{7: true})
	noteWedgedVMM("", []int{7}, "x")
	noteWedgedVMM("sbx_b", nil, "x")
	if got := wedgedSandboxIDs(); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}
