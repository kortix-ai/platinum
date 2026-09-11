//go:build linux

package main

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestJuiceFSSyncFSBoundsBlockedNativeFlushAndDeduplicatesRetries(t *testing.T) {
	oldNative, oldTimeout := juicefsSyncFSNative, juicefsSyncFSTimeout
	release := make(chan struct{})
	started := make(chan struct{})
	var calls atomic.Int32
	juicefsSyncFSCalls.Lock()
	juicefsSyncFSCalls.inflight = make(map[string]*juicefsSyncFSCall)
	juicefsSyncFSCalls.Unlock()
	juicefsSyncFSTimeout = 25 * time.Millisecond
	juicefsSyncFSNative = func(string) error {
		if calls.Add(1) == 1 {
			close(started)
		}
		<-release
		return nil
	}
	t.Cleanup(func() {
		close(release)
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			juicefsSyncFSCalls.Lock()
			remaining := len(juicefsSyncFSCalls.inflight)
			juicefsSyncFSCalls.Unlock()
			if remaining == 0 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		juicefsSyncFSNative, juicefsSyncFSTimeout = oldNative, oldTimeout
	})

	begin := time.Now()
	err := juicefsSyncFS("/blocked-export")
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("blocked syncfs did not return flush uncertainty: %v", err)
	}
	if elapsed := time.Since(begin); elapsed > 250*time.Millisecond {
		t.Fatalf("blocked syncfs was not bounded: %s", elapsed)
	}
	select {
	case <-started:
	default:
		t.Fatal("bounded flush did not start native syncfs")
	}
	if err := juicefsSyncFS("/blocked-export"); err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("retry did not preserve flush uncertainty: %v", err)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("blocked syncfs retry started %d native calls; want exactly one", got)
	}
}
