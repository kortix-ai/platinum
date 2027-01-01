package main

import (
	"os"
	"strings"
	"testing"
)

// A create on a hot template must not queue on the heavy-op gate.
//
// The gate (heavyOpsGate, 2 slots) is held for seconds by snapshot fetches. On
// prod, one day to 2026-10-14, 91 of the 104 creates that spent over 5 s in
// "materialize" never fetched a byte: they waited in this gate, p50 8.6 s and
// max 32 s, to run MaterializeFrom's ~3 ms fast path on a template that was
// already on disk. The create path therefore asks casMat.Fresh first, outside
// the gate, and only a create with bytes to move goes through heavyOp.
func TestCreateChecksHotTemplateBeforeTheHeavyGate(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	create := strings.Index(src, "Cause: chunkclass.CauseCreate}")
	if create < 0 {
		t.Fatal("create-path template materialize not found; update this guard with the code")
	}
	block := src[strings.LastIndex(src[:create], "if p.ManifestS3Key != \"\" && casMat != nil {"):create]
	fresh := strings.Index(block, "casMat.Fresh(")
	gate := strings.Index(block, "heavyOp(func() error {")
	if fresh < 0 {
		t.Fatal("the create path no longer asks casMat.Fresh before materializing")
	}
	if gate < 0 || fresh > gate {
		t.Fatalf("casMat.Fresh must run before heavyOp in the create path (fresh at %d, gate at %d)", fresh, gate)
	}
	if !strings.Contains(block[fresh:gate], "} else {") {
		t.Fatal("heavyOp must be reached only when Fresh says no")
	}
}
