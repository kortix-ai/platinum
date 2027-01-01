package main

import (
	"sync"
	"testing"
	"time"
)

// A hypervisor's exit takes a while: on prod the kernel's VM teardown took 124-270 ms
// after SIGTERM. That must not hold up its TAP's teardown: the ip and nft work starts at
// once, and the end of the VM is still not told before the exit.
func TestTheTAPGoesWhileItsVMExits(t *testing.T) {
	const id = "sbx_tappar"
	trackedVM(t, id, withVCPU+","+slowToTERM)
	var mu sync.Mutex
	var tapAt time.Time
	oldNft := runNft
	runNft = func(...string) ([]byte, error) {
		mu.Lock()
		defer mu.Unlock()
		if tapAt.IsZero() {
			tapAt = time.Now()
		}
		return nil, nil
	}
	t.Cleanup(func() { runNft = oldNft })

	t0 := time.Now()
	if err := stopVMKeepDisk(id); err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	mu.Lock()
	defer mu.Unlock()
	if tapAt.IsZero() {
		t.Fatal("the TAP was not taken down")
	}
	if d := tapAt.Sub(t0); d > slowExit/2 || took < slowExit {
		t.Fatalf("the TAP's teardown began after %v, and the stop took %v; the exit takes %v", d, took, slowExit)
	}
}
