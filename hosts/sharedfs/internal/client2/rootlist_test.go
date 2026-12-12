package client2

import (
	"syscall"
	"testing"
)

// A root of more pages than the mount reads ahead is not read ahead.
func TestRootListPagesCap(t *testing.T) {
	a, _, _ := realPair(t, nil)
	for i := 0; i < 1001; i++ {
		if _, errno := a.LibCreateFile(1, "f"+string(rune('a'+i%26))+string(rune('a'+i/26%26))+string(rune('a'+i/676)), nil); errno != 0 {
			t.Fatal(errno)
		}
	}
	if _, _, _, errno := a.readdirC1(1, rootListPages); errno != syscall.ENOSPC {
		t.Fatalf("a 1001-entry root read ahead: %v, want ENOSPC", errno)
	}
	ents, errno := a.readdir(1)
	if errno != 0 || len(ents) != 1001 {
		t.Fatalf("readdir: %d entries, %v", len(ents), errno)
	}
}
