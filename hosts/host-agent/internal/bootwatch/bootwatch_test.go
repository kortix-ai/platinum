package bootwatch

import (
	"testing"
	"time"
)

func TestParseMode(t *testing.T) {
	cases := map[string]Mode{
		"":        ModeMark, // unset → conservative default
		"mark":    ModeMark,
		"garbage": ModeMark, // unknown → conservative default
		"kill":    ModeKill,
		"off":     ModeOff,
	}
	for env, want := range cases {
		if got := ParseMode(env); got != want {
			t.Errorf("ParseMode(%q) = %v, want %v", env, got, want)
		}
	}
}

func TestTick(t *testing.T) {
	cases := []struct {
		name                               string
		mode                               Mode
		tracked, everReady, alive, expired bool
		want                               Action
	}{
		// untracked beats everything — never act on a VM that's gone (stop→start /
		// resize reused the slot → epoch mismatch → tracked=false), even past grace
		{"untracked stops", ModeKill, false, false, false, true, ActStop},
		{"untracked beats alive", ModeKill, false, false, true, false, ActStop},
		{"untracked beats everReady", ModeKill, false, true, false, true, ActStop},
		// a guest answering now always hands off — never reaped
		{"alive hands off", ModeKill, true, false, true, false, ActHandoff},
		{"alive hands off even past grace", ModeKill, true, false, true, true, ActHandoff},
		// a guest that answered once (everReady) is sacred: even silent + past grace
		// (e.g. later paused / snapshotted) it must NEVER be reaped
		{"everReady never reaped (silent, past grace, kill)", ModeKill, true, true, false, true, ActHandoff},
		{"everReady never reaped (mark)", ModeMark, true, true, false, true, ActHandoff},
		// still booting, never-ready, within grace → keep waiting
		{"booting waits", ModeKill, true, false, false, false, ActWait},
		{"booting waits (mark)", ModeMark, true, false, false, false, ActWait},
		// never answered AT ALL, past grace → reap per mode
		{"dead boot, kill mode reaps", ModeKill, true, false, false, true, ActReapKill},
		{"dead boot, mark mode logs only", ModeMark, true, false, false, true, ActReapMark},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := Tick(c.mode, c.tracked, c.everReady, c.alive, c.expired); got != c.want {
				t.Errorf("Tick(%v,tracked=%v,everReady=%v,alive=%v,expired=%v) = %v, want %v",
					c.mode, c.tracked, c.everReady, c.alive, c.expired, got, c.want)
			}
		})
	}
}

// A healthy box must never be killed: model the full probe sequence (boots after
// a few not-ready ticks) and assert it hands off before the grace deadline and
// never returns a reap action.
func TestTick_HealthyBootNeverReaped(t *testing.T) {
	// 3 not-ready ticks then alive, all within grace.
	seq := []struct{ alive, expired bool }{
		{false, false}, {false, false}, {false, false}, {true, false},
	}
	everReady := false
	for i, s := range seq {
		act := Tick(ModeKill, true, everReady, s.alive, s.expired)
		if act == ActReapKill || act == ActReapMark {
			t.Fatalf("tick %d: healthy boot was reaped (%v)", i, act)
		}
		if s.alive {
			everReady = true // caller records it on the vmEntry
			if act != ActHandoff {
				t.Fatalf("tick %d: alive guest did not hand off (%v)", i, act)
			}
			return // handed off — watchdog stops
		}
		if act != ActWait {
			t.Fatalf("tick %d: expected wait, got %v", i, act)
		}
	}
	t.Fatal("never handed off")
}

// Once a box has answered (everReady), a subsequent silent window past grace —
// e.g. a deliberate /pause or snapshot that freezes the guest while it's still
// in the vms map — must hand off, never reap. Regression guard for the
// adversarial "pause within boot window" finding.
func TestTick_PausedAfterReadyNeverReaped(t *testing.T) {
	if got := Tick(ModeKill, true, true /*everReady*/, false /*frozen*/, true /*past grace*/); got != ActHandoff {
		t.Fatalf("a once-ready, now-paused box was not handed off: %v", got)
	}
}

func TestGrace(t *testing.T) {
	ready := 15 * time.Second
	// explicit env wins (within bounds)
	if g := Grace("30", ready); g != 30*time.Second {
		t.Errorf("Grace(30) = %v, want 30s", g)
	}
	// unset → floor of 90s (6×15s = 90s, not > 90s, so floor applies)
	if g := Grace("", ready); g != 90*time.Second {
		t.Errorf("Grace(unset,15s) = %v, want 90s", g)
	}
	// scales with a raised ready timeout: 6×60s = 360s
	if g := Grace("", 60*time.Second); g != 360*time.Second {
		t.Errorf("Grace(unset,60s) = %v, want 360s", g)
	}
	// out-of-range env values are ignored → fall back to computed floor
	for _, bad := range []string{"0", "-5", "abc", "100000"} {
		if g := Grace(bad, ready); g != 90*time.Second {
			t.Errorf("Grace(%q) = %v, want 90s fallback", bad, g)
		}
	}
}

func TestInterval(t *testing.T) {
	if d := Interval(""); d != 3*time.Second {
		t.Errorf("Interval(unset) = %v, want 3s", d)
	}
	if d := Interval("5"); d != 5*time.Second {
		t.Errorf("Interval(5) = %v, want 5s", d)
	}
	for _, bad := range []string{"0", "-1", "x", "999"} {
		if d := Interval(bad); d != 3*time.Second {
			t.Errorf("Interval(%q) = %v, want 3s fallback", bad, d)
		}
	}
}

func TestPanicArg(t *testing.T) {
	if a := PanicArg(""); a != "panic=-1" {
		t.Errorf("PanicArg(unset) = %q, want panic=-1", a)
	}
	if a := PanicArg("0"); a != "panic=0" {
		t.Errorf("PanicArg(0) = %q, want panic=0", a)
	}
}
