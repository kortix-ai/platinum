package main

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A volume sync whose commit vold refused rather than freeze a guest that
// writes faster than its device takes it (prod 2026-11-04) waits and runs
// again, like one whose commit ran out of time; other failures still fail.
func TestVolSyncTreatsGuestWritingHardAsAStall(t *testing.T) {
	hard := fmt.Errorf("commit: %w", &vold.CodedError{Code: vold.ErrCodeGuestWritingHard, Retryable: true, Msg: "sync timed out"})
	if err := volSyncStalled(hard); !errors.Is(err, errVolSyncStalled) {
		t.Fatalf("guest_writing_hard: %v, want a stall", err)
	}
	if err := volSyncStalled(context.DeadlineExceeded); !errors.Is(err, errVolSyncStalled) {
		t.Fatalf("deadline: %v, want a stall", err)
	}
	if err := volSyncStalled(&vold.CodedError{Code: "commit_failed", Msg: "S3 403"}); err != nil {
		t.Fatalf("commit_failed: %v, want no stall", err)
	}
}
