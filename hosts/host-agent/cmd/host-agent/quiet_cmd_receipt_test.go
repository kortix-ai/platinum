package main

import "testing"

// Only background gateway merges lose their receipt line; every op an operator
// or the latency work reads keeps it.
func TestQuietCmdReceiptIsOnlyTheGatewayMerge(t *testing.T) {
	if len(quietCmdReceipt) != 1 || !quietCmdReceipt["volume.gateway.merge"] {
		t.Fatalf("quietCmdReceipt = %v, want only volume.gateway.merge", quietCmdReceipt)
	}
	for _, op := range []string{"sandbox.create", "sandbox.start", "sandbox.stop", "sandbox.resume", "volume.sync",
		"volume.mount", "template.materialize", "sandbox.grow_disk"} {
		if quietCmdReceipt[op] {
			t.Fatalf("%s must keep its receipt line", op)
		}
	}
}
