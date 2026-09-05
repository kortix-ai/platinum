//go:build linux

package main

import (
	"context"
	"encoding/json"
	"testing"
)

func TestSandboxDeleteRejectsMissingOrConflictingIdentityBeforeSuccess(t *testing.T) {
	oldURL, oldHost := cpURL, hostID
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	server, completions := captureJuiceFSCompletions(t)
	cpURL, hostID = server.URL, "host_delete_identity"
	envelopeID := "sbx_delete_expected"
	for _, payload := range []string{`{}`, `{"sandboxId":""}`, `{"sandboxId":".."}`, `{"sandboxId":"sbx_other"}`, `{"sandboxId":`} {
		before := len(*completions)
		handle(context.Background(), hostCommand{ID: "cmd_delete_invalid", SandboxID: &envelopeID, Op: "sandbox.delete", Payload: json.RawMessage(payload)})
		if len(*completions) != before+1 {
			t.Fatalf("missing rejection completion for %q", payload)
		}
		completion := (*completions)[before]
		if completion["status"] == "done" || completion["stateUpdate"] != nil {
			t.Fatalf("invalid delete reported a cleanup: %#v", completion)
		}
	}
}
