package main

import (
	"os"
	"os/exec"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A tracked CH whose exit takes a while (on prod the kernel's VM teardown took
// 124-270 ms after SIGTERM) must not hold up its TAP's teardown: the ip/nft
// work starts at once, and teardownVM still returns only after the exit.
func TestTeardownVMTakesTheTAPWhileCHExits(t *testing.T) {
	const exitTakes = 300 * time.Millisecond
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var tapAt time.Time
	oldWait, oldNft := chProcessWait, runNft
	chProcessWait = func(p *os.Process) {
		time.Sleep(exitTakes)
		_, _ = p.Wait()
	}
	runNft = func(args ...string) ([]byte, error) {
		mu.Lock()
		if tapAt.IsZero() {
			tapAt = time.Now()
		}
		mu.Unlock()
		return nil, nil
	}
	t.Cleanup(func() { chProcessWait, runNft = oldWait, oldNft })

	withVMs(t, map[string]*vmEntry{
		"sbx_tappar": {cmd: cmd, jailDir: t.TempDir(), tapName: "pt-tap-tappar"},
	}, func() {
		t0 := time.Now()
		teardownVM("sbx_tappar", true)
		took := time.Since(t0)
		mu.Lock()
		defer mu.Unlock()
		if tapAt.IsZero() {
			t.Fatal("teardownTAP never ran")
		}
		if d := tapAt.Sub(t0); d > exitTakes/2 {
			t.Fatalf("the TAP's teardown started %v in, behind CH's %v exit", d, exitTakes)
		}
		if took < exitTakes {
			t.Fatalf("teardownVM returned after %v, before CH's %v exit", took, exitTakes)
		}
	})
}

// A recovery-rebuilt entry (no tracked process) has no proof of death, so its
// TAP keeps the old order: it goes only after the kill pass finds no survivor.
func TestTeardownVMWithoutATrackedProcessKeepsTheOrder(t *testing.T) {
	var calls int
	oldNft := runNft
	runNft = func(args ...string) ([]byte, error) { calls++; return nil, nil }
	t.Cleanup(func() { runNft = oldNft })
	withVMs(t, map[string]*vmEntry{
		"sbx_rebuilt": {jailDir: t.TempDir(), tapName: "pt-tap-rebuilt"},
	}, func() {
		teardownVM("sbx_rebuilt", true)
	})
	if calls == 0 {
		t.Fatal("a rebuilt entry with no surviving CH must still have its TAP torn down")
	}
}
