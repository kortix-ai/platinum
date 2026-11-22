package client2

import (
	"testing"
	"time"
)

// A program writes a file it keeps open (a simulation's trajectory): another
// mount sees the bytes within a few seconds, not only once it is closed.
func TestOpenFileReachesOtherMountsBeforeClose(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "traj", nil)
	if errno != 0 {
		t.Fatal(errno)
	}
	w, errno := a.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer w.Close()
	frame := make([]byte, 4096)
	deadline := time.Now().Add(openPubAfter + 5*time.Second)
	for off := int64(0); ; off += int64(len(frame)) {
		if errno := w.WriteAt(frame, off); errno != 0 {
			t.Fatal(errno)
		}
		r, errno := b.OpenIno(ino, false)
		if errno != 0 {
			t.Fatal(errno)
		}
		got, _, _ := r.ReadAll()
		r.Close()
		if len(got) > 0 {
			t.Logf("other mount saw %d of %d bytes while the writer kept the file open", len(got), off+int64(len(frame)))
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("other mount still sees an empty file after %v of writes into an open file", openPubAfter+5*time.Second)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
