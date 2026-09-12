package main

import (
	"testing"
	"time"
)

// The budget is a function of guest RAM, and the numbers here are the same ones
// apps/api/src/hostCommandPolicy.ts mirrors. If this table moves, that file's
// PREFAULT_HOST_* constants move with it — its own drift guard reads this source
// file and fails otherwise.
func TestPrefaultWaitBudget_ScalesWithGuestRAM(t *testing.T) {
	for _, tc := range []struct {
		name  string
		ramMb int
		want  time.Duration
	}{
		{"pt-base 768 MiB", 768, 67500 * time.Millisecond}, // 45s + 22.5s — not a whole second
		{"512 MiB", 512, 60 * time.Second},
		{"1 GiB", 1024, 75 * time.Second},
		{"8 GiB", 8192, 285 * time.Second},
		{"16 GiB", 16384, 525 * time.Second},
		{"32 GiB hits the cap", 32768, 900 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := prefaultWaitBudget(tc.ramMb); got != tc.want {
				t.Fatalf("prefaultWaitBudget(%d) = %s, want %s", tc.ramMb, got, tc.want)
			}
		})
	}
}

// Unknown size must take the CEILING. A vmEntry rebuilt by recovery can carry
// ramMb 0, and guessing small there is the guess that discards a guest's RAM.
func TestPrefaultWaitBudget_UnknownSizeTakesTheCeiling(t *testing.T) {
	for _, ram := range []int{0, -1, -4096} {
		if got := prefaultWaitBudget(ram); got != prefaultCeilingMax {
			t.Fatalf("prefaultWaitBudget(%d) = %s, want the ceiling %s", ram, got, prefaultCeilingMax)
		}
	}
}

// THE CLAMP. The control plane derives its stop deadline from prefaultCeilingMax
// compiled in at both ends and cannot learn a value set only in this process's
// environment. So the knob may lower the ceiling and must not raise it: a host
// that outwaits the CP gets its healthy stop reaped as a crash, its real
// completion dropped as a duplicate, and a second stop enqueued on top.
func TestPrefaultWaitBudget_OverrideCannotRaiseTheCeiling(t *testing.T) {
	t.Setenv("PT_PREFAULT_WAIT_MAX_S", "3600")
	if got := prefaultWaitBudget(32768); got != prefaultCeilingMax {
		t.Fatalf("a 3600s override produced %s — the host would outwait the CP; want the %s clamp", got, prefaultCeilingMax)
	}
	// Unknown size resolves to the ceiling too, so it must be clamped on that path
	// as well — that is the branch that returns `ceiling` directly.
	if got := prefaultWaitBudget(0); got != prefaultCeilingMax {
		t.Fatalf("unknown size with a 3600s override produced %s, want %s", got, prefaultCeilingMax)
	}
}

// Lowering stays honoured: that direction can only make the host give up sooner
// than the CP is willing to wait, which never trips the reaper.
func TestPrefaultWaitBudget_OverrideCanStillLower(t *testing.T) {
	t.Setenv("PT_PREFAULT_WAIT_MAX_S", "120")
	if got := prefaultWaitBudget(32768); got != 120*time.Second {
		t.Fatalf("prefaultWaitBudget(32768) with a 120s override = %s, want 120s", got)
	}
	// A small guest is below the lowered ceiling and is unaffected by it.
	if got := prefaultWaitBudget(768); got != 67500*time.Millisecond {
		t.Fatalf("prefaultWaitBudget(768) with a 120s override = %s, want 67.5s", got)
	}
}

// Garbage and zero are ignored rather than treated as "no wait at all" — a
// budget of 0 would discard every resumed guest's RAM on the first stop.
func TestPrefaultWaitBudget_RejectsUnusableOverrides(t *testing.T) {
	for _, v := range []string{"", "0", "-5", "abc", "900s"} {
		t.Setenv("PT_PREFAULT_WAIT_MAX_S", v)
		if got := prefaultWaitBudget(32768); got != prefaultCeilingMax {
			t.Fatalf("PT_PREFAULT_WAIT_MAX_S=%q gave %s, want the default ceiling %s", v, got, prefaultCeilingMax)
		}
	}
}
