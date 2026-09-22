//go:build linux

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"strings"
	"testing"
)

// `volume.juicefs_usage` reports failure by setting ONLY errMsg. The root-only
// journal is the single place an operator is told to look for the cause, and
// it recorded `failed on this host: <nil>` for every handler shaped like this
// while the control plane was given the redacted "JuiceFS command failed" —
// observed live. The diagnosis has to exist somewhere.
func TestAMessageOnlyHandlerStillWritesACauseToTheRootJournal(t *testing.T) {
	oldRoot, oldURL, oldHost := juicefsOperationStateRoot, cpURL, hostID
	juicefsOperationStateRoot = t.TempDir()
	server, completions := captureJuiceFSCompletions(t)
	cpURL, hostID = server.URL, "host_usage_diagnosis"
	var journal bytes.Buffer
	oldWriter := log.Writer()
	log.SetOutput(&journal)
	t.Cleanup(func() {
		log.SetOutput(oldWriter)
		juicefsOperationStateRoot, cpURL, hostID = oldRoot, oldURL, oldHost
	})

	payload := json.RawMessage(`{"operationId":"op_usage_diag","volumeId":"vol_usage_diag","organizationId":"org_usage_diag","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":1,"namespaceFingerprint":"` + strings.Repeat("a", 64) + `"}`)
	handle(context.Background(), hostCommand{ID: "cmd_usage_diag", Op: "volume.juicefs_usage", Payload: payload})

	if len(*completions) != 1 || (*completions)[0]["status"] == "done" {
		t.Fatalf("the usage command was expected to fail in this environment: %#v", *completions)
	}
	var line string
	for _, l := range strings.Split(journal.String(), "\n") {
		if strings.Contains(l, "volume.juicefs_usage failed on this host:") {
			line = l
		}
	}
	if line == "" {
		t.Fatalf("nothing was written to the root journal:\n%s", journal.String())
	}
	cause := strings.TrimSpace(strings.SplitN(line, "failed on this host:", 2)[1])
	if cause == "" || cause == "<nil>" {
		t.Fatalf("the root journal recorded no cause: %q", line)
	}
	// And the control plane still gets only the redaction.
	if got := (*completions)[0]["errorMessage"]; got != "JuiceFS command failed" {
		t.Fatalf("the control-plane boundary changed: %#v", got)
	}
}

// A root mount that is briefly unhealthy is a PRECONDITION refusal: the command
// never reached the filesystem, so nothing was created and the next attempt can
// succeed. Every JuiceFS command carries maxAttempts=1, so reporting it as an
// ordinary failure left the volume permanently `failed` with nothing to retry
// it — measured on the two-host rig as two creates and one resize lost to a
// blip that lasted seconds.
//
// `retryable` was the first answer and it was the wrong one. That status sends
// the control plane down the STATUS path, and the started intent is written
// before the mutating switch runs: reconstruction finds a `started` receipt for
// an operation that never began, holds it for the manual-resolution grace, and
// fences it `manual_required` — an operator ticket for a create that never
// happened. The refusal now retires the intent this invocation wrote and
// reports `failed` carrying the refusal verbatim, which is the message the
// control plane's retry decision reads to redeliver the ORIGINAL operation
// (juicefsOperationRetry.ts). Replay from scratch is what "replay the same
// operation" was always supposed to mean.
func TestATransientHostMountRefusalReplaysInsteadOfFencingAnOperationThatNeverBegan(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldCreate := juicefsCreateVolume
	oldURL, oldHost := cpURL, hostID
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() {
		juicefsOperationStateRoot = oldRoot
		juicefsCreateVolume = oldCreate
		cpURL, hostID = oldURL, oldHost
	})

	juicefsCreateVolume = func(string, string, int64, int64, string, string) (juicefsVolumeMeta, error) {
		return juicefsVolumeMeta{}, errors.New("JuiceFS host mount is not healthy")
	}
	server, completions := captureJuiceFSCompletions(t)
	cpURL, hostID = server.URL, "host_transient_refusal"
	payload := json.RawMessage(`{"operationId":"op_transient_create","volumeId":"vol_transient","organizationId":"org_transient","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":1,"namespaceFingerprint":"` + strings.Repeat("e", 64) + `"}`)
	handle(context.Background(), hostCommand{ID: "cmd_transient_create", Op: "volume.juicefs_create", Payload: payload})

	if len(*completions) != 1 {
		t.Fatalf("expected one completion, got %#v", *completions)
	}
	got := (*completions)[0]
	if got["status"] != "failed" {
		t.Fatalf("the refusal did not take the replay path: %#v", got)
	}
	// The whole point of `failed` here: the receipt this invocation wrote is
	// gone, so redelivery runs the handler from scratch instead of asking the
	// status path to reconstruct an effect that never existed.
	if _, err := os.Stat(juicefsOperationReceiptPath("op_transient_create")); !os.IsNotExist(err) {
		t.Fatalf("the started intent survived a refusal that changed nothing: %v", err)
	}
	// The control plane must be told what to do, and must not be told where.
	errText, _ := got["errorMessage"].(string)
	if errText != "JuiceFS host storage was momentarily unavailable; replay the same operation" {
		t.Fatalf("the control plane was given the wrong refusal: %q", errText)
	}
	for _, leak := range []string{"/", "postgres", "http", "s3", "vol_transient", "org_transient"} {
		if strings.Contains(strings.ToLower(errText), leak) {
			t.Fatalf("the refusal leaked a coordinate (%q): %q", leak, errText)
		}
	}
}

// A namespace mismatch is NOT transient: that host is wrong for this volume
// until an operator changes something, and replaying it forever would hide a
// real misconfiguration. It must still terminalize, redacted as before.
func TestAStaleNamespaceStillFailsTerminally(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	oldCreate := juicefsCreateVolume
	oldURL, oldHost := cpURL, hostID
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() {
		juicefsOperationStateRoot = oldRoot
		juicefsCreateVolume = oldCreate
		cpURL, hostID = oldURL, oldHost
	})

	juicefsCreateVolume = func(string, string, int64, int64, string, string) (juicefsVolumeMeta, error) {
		return juicefsVolumeMeta{}, errors.New("JuiceFS host namespace capability is stale or mismatched")
	}
	server, completions := captureJuiceFSCompletions(t)
	cpURL, hostID = server.URL, "host_transient_refusal"
	payload := json.RawMessage(`{"operationId":"op_stale_ns","volumeId":"vol_stale_ns","organizationId":"org_transient","quotaBytes":1073741824,"inodeQuota":1000,"volumeGeneration":1,"namespaceFingerprint":"` + strings.Repeat("f", 64) + `"}`)
	handle(context.Background(), hostCommand{ID: "cmd_stale_ns", Op: "volume.juicefs_create", Payload: payload})

	if len(*completions) != 1 || (*completions)[0]["status"] != "failed" {
		t.Fatalf("a stale namespace did not terminalize: %#v", *completions)
	}
	if got := (*completions)[0]["errorMessage"]; got != "JuiceFS command failed" {
		t.Fatalf("the redaction boundary changed: %#v", got)
	}
}
