//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The pre-spawn read is skipped only for an image that carries its wake-up
// pages, on a CH that replays them, when nobody set the knob.
func TestResumeSyncWarmBudgetSkipsTheReadForAnImageWithHotPages(t *testing.T) {
	oldProbe := chHasHotReplay
	t.Cleanup(func() { chHasHotReplay = oldProbe })
	withHot := t.TempDir()
	if err := os.WriteFile(filepath.Join(withHot, "memory-hot"), append([]byte("PTHOT001"), make([]byte, 8)...), 0o600); err != nil {
		t.Fatal(err)
	}
	torn := t.TempDir()
	if err := os.WriteFile(filepath.Join(torn, "memory-hot"), []byte("PTHOT"), 0o600); err != nil {
		t.Fatal(err)
	}
	without := t.TempDir()

	for _, c := range []struct {
		name   string
		replay bool
		dir    string
		env    string // "-" = unset
		want   time.Duration
	}{
		{"hot pages on a replaying CH", true, withHot, "-", 0},
		{"no hot pages: an older CH took it", true, without, "-", 3 * time.Second},
		{"a torn memory-hot", true, torn, "-", 3 * time.Second},
		{"a CH without the replay", false, withHot, "-", 3 * time.Second},
		{"the knob set wins", true, withHot, "1500", 1500 * time.Millisecond},
		{"the knob set to the default still reads", true, withHot, "3000", 3 * time.Second},
	} {
		t.Run(c.name, func(t *testing.T) {
			replay := c.replay
			chHasHotReplay = func() bool { return replay }
			if c.env == "-" {
				t.Setenv("PT_RESUME_SYNC_WARM_MS", "")
				os.Unsetenv("PT_RESUME_SYNC_WARM_MS")
			} else {
				t.Setenv("PT_RESUME_SYNC_WARM_MS", c.env)
			}
			if got := resumeSyncWarmBudget(c.dir); got != c.want {
				t.Fatalf("budget %v, want %v", got, c.want)
			}
		})
	}
}
