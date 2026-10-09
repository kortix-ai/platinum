//go:build linux

package ublk

import (
	"errors"
	"testing"
	"time"
)

// DEL_DEV on a device something still holds open never returns. Recovery
// replaces such a device, and must move on instead of waiting with it.
func TestDeleteWithinGivesUpOnAStuckDelete(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	deleteDev = func(int) error { <-release; return nil }
	defer func() { deleteDev = Delete }()

	start := time.Now()
	err := DeleteWithin(3, 50*time.Millisecond)
	if !errors.Is(err, ErrDeleteTimeout) {
		t.Fatalf("err = %v, want ErrDeleteTimeout", err)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("returned after %v", took)
	}

	deleteDev = func(int) error { return nil }
	if err := DeleteWithin(3, time.Second); err != nil {
		t.Fatalf("a delete that finishes: %v", err)
	}
}
