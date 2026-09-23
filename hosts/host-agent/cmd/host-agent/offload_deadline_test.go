package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func offloadCmd(visibilityS int64, receivedAt time.Time) hostCommand {
	v := visibilityS
	return hostCommand{ID: "cmd_1", Op: "sandbox.backup", VisibilityTimeoutS: &v, receivedAt: receivedAt}
}

// The upload must end before the reaper's deadline less the completion margin,
// however long staging took.
func TestOffloadUploadEndsBeforeTheControlPlaneReapsIt(t *testing.T) {
	received := time.Now()
	c := offloadCmd(2648, received)
	// Staging took ten minutes.
	ctx, cancel, err := offloadUploadContext(c, received.Add(10*time.Minute))
	if err != nil {
		t.Fatalf("unexpected refusal: %v", err)
	}
	defer cancel()
	deadline, ok := ctx.Deadline()
	if !ok {
		t.Fatal("the upload context carries no deadline")
	}
	reap := received.Add(2648 * time.Second)
	if got := reap.Sub(deadline); got != offloadCompletionMargin {
		t.Fatalf("upload deadline sits %s before the reap, want exactly the %s completion margin", got, offloadCompletionMargin)
	}
}

// A redelivery moves picked_at later on the control plane, never earlier, and
// the host keeps its first receipt, so the host's deadline is never the later one.
func TestOffloadDeadlineIsCountedFromTheFirstReceipt(t *testing.T) {
	first := time.Now().Add(-5 * time.Minute)
	d, ok := offloadUploadDeadline(offloadCmd(1800, first))
	if !ok {
		t.Fatal("expected a deadline")
	}
	if want := first.Add(1800*time.Second - offloadCompletionMargin); !d.Equal(want) {
		t.Fatalf("deadline %v, want %v", d, want)
	}
}

func TestOffloadUploadIsRefusedWhenStagingSpentTheWindow(t *testing.T) {
	received := time.Now()
	c := offloadCmd(1800, received)
	_, _, err := offloadUploadContext(c, received.Add(1800*time.Second-offloadCompletionMargin))
	if !errors.Is(err, errOffloadWindowSpent) {
		t.Fatalf("an upload with no time left must be refused before it starts, got %v", err)
	}
}

// The page groups by message, so the refusal must read the same however late it
// is and whatever deadline it missed. With the durations in it, prod paged once
// per failure: ~1,500 distinct "errors" for one backlog.
func TestOffloadRefusalIsOneMessage(t *testing.T) {
	received := time.Now().Add(-3 * time.Hour)
	a := offloadWindowSpent(offloadCmd(3180, received), received.Add(50*time.Minute))
	b := offloadWindowSpent(offloadCmd(2849, received), received.Add(2*time.Hour+19*time.Minute))
	if a == nil || b == nil || a.Error() != b.Error() {
		t.Fatalf("refusals differ: %q vs %q", a, b)
	}
}

// Checked when the slot is granted, so a command that waited out its window in
// the slot queue is refused before it clones or tars anything.
func TestOffloadExpiredOnSlot(t *testing.T) {
	if err := offloadExpiredOnSlot(offloadCmd(3180, time.Now().Add(-2*time.Hour))); !errors.Is(err, errOffloadWindowSpent) {
		t.Fatalf("an expired command must be refused on its slot, got %v", err)
	}
	if err := offloadExpiredOnSlot(offloadCmd(3180, time.Now())); err != nil {
		t.Fatalf("a command with time left must proceed, got %v", err)
	}
	if err := offloadExpiredOnSlot(hostCommand{ID: "cmd_1", receivedAt: time.Now()}); err != nil {
		t.Fatalf("a command with no deadline must proceed, got %v", err)
	}
}

// An older control plane returns no visibility_timeout_s; the upload keeps only
// its own size-derived budget, exactly as before.
func TestOffloadUploadWithoutADeadlineIsUnbounded(t *testing.T) {
	for name, c := range map[string]hostCommand{
		"no visibility":   {ID: "cmd_1", receivedAt: time.Now()},
		"no receipt time": offloadCmd(1800, time.Time{}),
		"zero visibility": offloadCmd(0, time.Now()),
	} {
		ctx, cancel, err := offloadUploadContext(c, time.Now())
		if err != nil {
			t.Fatalf("%s: unexpected refusal: %v", name, err)
		}
		if _, ok := ctx.Deadline(); ok {
			t.Fatalf("%s: no deadline expected", name)
		}
		cancel()
		if ctx.Err() != context.Canceled {
			t.Fatalf("%s: cancel did not release the context", name)
		}
	}
}

// The field name is the control plane's column, returned by the poll claim's
// RETURNING *; a rename on either side silently disables the bound.
func TestOffloadDeadlineReadsTheClaimColumn(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(src), "`json:\"visibility_timeout_s,omitempty\"`") {
		t.Fatal("hostCommand no longer decodes visibility_timeout_s")
	}
	if !strings.Contains(string(src), "c.receivedAt = receivedAt") {
		t.Fatal("the poll loop no longer stamps receivedAt")
	}
	if n := strings.Count(string(src), "offloadExpiredOnSlot(c)"); n != 2 {
		t.Fatalf("archive and backup must each refuse an expired command on their slot, found %d checks", n)
	}
	for _, call := range []string{"offloadUploadContext(c, time.Now())", "offloadUploadContext(c, uploadStart)"} {
		if !strings.Contains(string(src), call) {
			t.Fatalf("an offload upload no longer honours the deadline: %s", call)
		}
	}
}
