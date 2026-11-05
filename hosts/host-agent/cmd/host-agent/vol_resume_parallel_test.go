package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A resume with several volumes asks the guest about all of them at once: the
// mount check of the first cannot finish until the second has been asked too.
func TestMountCheckAfterRestoreRunsTogether(t *testing.T) {
	var mu sync.Mutex
	inFlight := 0
	both := make(chan struct{})
	old := volGuestMountFn
	t.Cleanup(func() { volGuestMountFn = old })
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		mu.Lock()
		inFlight++
		if inFlight == 2 {
			close(both)
		}
		mu.Unlock()
		select {
		case <-both:
			return "/dev/vdb", nil
		case <-time.After(5 * time.Second):
			return "", errors.New("the second mount was never asked while the first waited")
		}
	}
	snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b")})
	if err := volEnsureMountedAfterRestore("sbx_par", snap); err != nil {
		t.Fatal(err)
	}
}

// The first failing mount in the image's order is the one reported.
func TestMountCheckAfterRestoreReportsFirstFailureInOrder(t *testing.T) {
	old := volGuestMountFn
	t.Cleanup(func() { volGuestMountFn = old })
	oldDelays := volMountRetryDelays
	volMountRetryDelays = nil
	t.Cleanup(func() { volMountRetryDelays = oldDelays })
	volGuestMountFn = func(_ context.Context, _ string, req vold.GuestMountReq) (string, error) {
		if req.Serial == "a" {
			time.Sleep(50 * time.Millisecond)
		}
		return "", errors.New("no such disk " + req.Serial)
	}
	snap := writeVolMetas(t, []volMeta{meta("a", "/a"), meta("b", "/b")})
	err := volEnsureMountedAfterRestore("sbx_par", snap)
	var ce *vold.CodedError
	if !errors.As(err, &ce) || ce.Msg == "" || !strings.Contains(ce.Msg, "/a") {
		t.Fatalf("err = %v, want the failure of /a", err)
	}
}
