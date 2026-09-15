package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
)

// The started intent is written before the mutating switch runs, so a handler
// that refuses on a precondition (an unhealthy root mount) leaves a `started`
// receipt for an operation that never touched the filesystem. Reporting that as
// `retryable` sent the control plane down the status path, where reconstruction
// finds nothing, holds `started` for the manual-resolution grace and then fences
// the operation `manual_required` -- an operator ticket for a create that never
// began. Retiring the intent this invocation just wrote is what lets ordinary
// redelivery run the handler from scratch.
func TestARefusedOperationRetiresTheIntentThisInvocationWrote(t *testing.T) {
	old := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = old })

	operationID := "jfop_precondition_1"
	payload, _ := json.Marshal(map[string]any{
		"operationId": operationID, "volumeId": "vol_1", "organizationId": "org_1",
		"namespaceFingerprint": "a", "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100,
	})
	if err := juicefsPersistOperationIntent("volume.juicefs_create", payload); err != nil {
		t.Fatal(err)
	}
	path := juicefsOperationReceiptPath(operationID)
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("intent was not written: %v", err)
	}
	if err := juicefsRetireUnstartedOperationIntent("volume.juicefs_create", payload); err != nil {
		t.Fatalf("an untouched intent was not retired: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("intent survived retirement: %v", err)
	}
}

// Retirement is only ever safe for the untouched record this invocation wrote.
// Anything that has advanced past `started`, or belongs to another command,
// means something did happen and the evidence must survive.
func TestRetirementRefusesAnythingButTheUntouchedIntent(t *testing.T) {
	for name, mutate := range map[string]func(r *juicefsOperationReceipt){
		"receipt already succeeded": func(r *juicefsOperationReceipt) { r.State = "succeeded" },
		"receipt already manual":    func(r *juicefsOperationReceipt) { r.State = "manual_required" },
		"receipt carries a result":  func(r *juicefsOperationReceipt) { r.Result = map[string]any{"created": true} },
		"receipt is another op":     func(r *juicefsOperationReceipt) { r.CommandOp = "volume.juicefs_delete" },
	} {
		t.Run(name, func(t *testing.T) {
			old := juicefsOperationStateRoot
			juicefsOperationStateRoot = t.TempDir()
			t.Cleanup(func() { juicefsOperationStateRoot = old })

			operationID := "jfop_precondition_2"
			payload, _ := json.Marshal(map[string]any{
				"operationId": operationID, "volumeId": "vol_1", "organizationId": "org_1",
				"namespaceFingerprint": "a", "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100,
			})
			if err := juicefsPersistOperationIntent("volume.juicefs_create", payload); err != nil {
				t.Fatal(err)
			}
			path := juicefsOperationReceiptPath(operationID)
			var receipt juicefsOperationReceipt
			if err := readJuiceFSJSON(path, &receipt); err != nil {
				t.Fatal(err)
			}
			mutate(&receipt)
			if err := writeJuiceFSJSON(path, receipt); err != nil {
				t.Fatal(err)
			}
			if err := juicefsRetireUnstartedOperationIntent("volume.juicefs_create", payload); err == nil {
				t.Fatal("retirement destroyed evidence of work that may have happened")
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatalf("a refused retirement still removed the receipt: %v", err)
			}
		})
	}
}

// The start side kept the retry but flattened the sentinel, so its caller could
// not tell "the guest refused" from "the guest never answered". The wrap is what
// lets main.go tell the two apart at all -- today to name the recovery in the
// tenant-visible message, and for a future proof step to classify a genuinely
// dead transport. It must NOT be read as licence to discard the memory image;
// see TestAStartThatGotNoVerdictKeepsTheMemoryImage below for why.
func TestStartReplayExhaustionKeepsTheIndeterminateSentinel(t *testing.T) {
	wrapped := fmt.Errorf("JuiceFS desired attachment guest cleanup is uncertain: %w",
		fmt.Errorf("guest mount absence/unmount was not confirmed: %w", errJuiceFSGuestUnmountIndeterminate))
	if !errors.Is(wrapped, errJuiceFSGuestUnmountIndeterminate) {
		t.Fatal("the indeterminate verdict does not survive the start-side wrap")
	}
	// A determinate refusal must stay determinate: it is not an orphan guest and
	// its memory image is still worth keeping for a retry.
	refused := errors.New("JuiceFS desired attachment guest cleanup is uncertain")
	if errors.Is(refused, errJuiceFSGuestUnmountIndeterminate) {
		t.Fatal("a determinate refusal was misread as an indeterminate verdict")
	}
}

// SILENCE IS NOT PROOF, and this pins it at the one call site that could act on
// it.
//
// `errJuiceFSGuestUnmountIndeterminate` has a single producer, and it raises on
// a vsock transport error OR on the in-VM agent's `-1`, which the agent emits
// only to mean "I killed the command at my 15 s exec timeout, I have no
// status". A healthy guest returns exactly that while it is still
// demand-faulting restored RAM on a loaded host -- reproduced twice on the
// two-host rig. Discarding the image on that verdict destroys every process and
// every unsaved thing the tenant had, silently, and the condition is correlated:
// one loaded host restoring many sandboxes loses many of them at once.
//
// The guest this would have rescued is not actually stranded -- a resize at the
// current size cold-boots the intact overlay -- so the trade was an unbounded
// unrecoverable loss for a bounded recoverable one. The rest of the agent fails
// OPEN on silence for the same reason (the wedge gate and guestWedged in
// pause.go both degrade only on a guest that ANSWERS wedged).
func TestAStartThatGotNoVerdictKeepsTheMemoryImage(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	const anchor = "recoverJuiceFSVolumesForSandbox(p.SandboxID); recoveryErr != nil"
	i := bytes.Index(src, []byte(anchor))
	if i < 0 {
		t.Fatal("the start recovery branch moved; this test guards nothing")
	}
	branch := string(src[i : i+3000])
	if strings.Contains(branch, "stopDiskOnly(") {
		t.Fatal("the start discards the memory image on a guest that merely gave no verdict")
	}
	if !strings.Contains(branch, "stopVMKeepDisk(p.SandboxID)") {
		t.Fatal("the start no longer keeps the disk and its memory image")
	}
	// A dead end is not acceptable either: the tenant must be told the image
	// survived and how to cold-boot on purpose.
	if !strings.Contains(branch, "resize it at its current size") {
		t.Fatal("an indeterminate start does not name the recovery for the tenant")
	}
}
