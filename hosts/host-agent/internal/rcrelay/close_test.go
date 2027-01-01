package rcrelay

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// A relay closed before its server got to run must be done with its socket when
// Close returns. The late server closed its listener only once it ran, which
// unlinks the path, and by then the next relay of the same VM had its own there.
func TestCloseIsDoneWithTheSocket(t *testing.T) {
	// One processor: the server's goroutine cannot run before this one waits.
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	path := filepath.Join(t.TempDir(), "s")
	for i := 0; i < 50; i++ {
		_ = os.Remove(path)
		ln, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		old := Serve(ln, "10.42.0.9", "/nonexistent")
		_ = old.Close()
		_ = os.Remove(path)
		next, err := net.Listen("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Millisecond)
		_, err = os.Stat(path)
		_ = next.Close()
		if err != nil {
			t.Fatalf("round %d: closing the old relay removed the next one's socket: %v", i, err)
		}
	}
}
