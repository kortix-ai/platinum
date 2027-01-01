package client2

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// A close (publish under a lease: fd.mu, then c.mu in leasedPublish) racing
// the drop of the same inode's cache (an unlink: dropFile) must not
// deadlock; dropFile used to take c.mu, then fd.mu.
func TestDropFileRacesLeasedPublish(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "dr")
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 300; i++ {
			f, _, errno := a.Create(d, fmt.Sprintf("f%d", i), 0o644, true, false)
			if errno != 0 {
				t.Errorf("create: %v", errno)
				return
			}
			f.WriteAt(make([]byte, 1000+i), 0)
			var wg sync.WaitGroup
			wg.Add(2)
			go func() { defer wg.Done(); f.Close() }()
			go func() { defer wg.Done(); a.dropFile(f.Ino) }()
			wg.Wait()
		}
	}()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatal("close and dropFile of the same inode deadlocked")
	}
}
