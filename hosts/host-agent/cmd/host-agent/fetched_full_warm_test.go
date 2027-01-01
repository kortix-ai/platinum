package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFetchedFullWarmPrivateDescriptorSurvivesPublication(t *testing.T) {
	dir := t.TempDir()
	staging := filepath.Join(dir, "candidate")
	if err := os.Mkdir(staging, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, "memory-ranges"), make([]byte, 2<<20), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(staging, "state.json"), []byte(`{"state":1}`), 0600); err != nil {
		t.Fatal(err)
	}
	w := &fetchedFullWarm{}
	if !w.begin(staging) {
		t.Fatal("full warm not started")
	}
	defer w.join()
	live := filepath.Join(dir, "live")
	if err := os.Rename(staging, live); err != nil {
		t.Fatal(err)
	}
	if !w.matches(live) {
		t.Fatal("renamed exact inode not accepted")
	}
	w.join()
	if w.begin(live) {
		t.Fatal("second reader started")
	}
	// Equal size and contents never confer inode identity.
	if err := os.Rename(filepath.Join(live, "memory-ranges"), filepath.Join(live, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(live, "memory-ranges"), make([]byte, 2<<20), 0600); err != nil {
		t.Fatal(err)
	}
	if w.matches(live) {
		t.Fatal("replacement inode accepted")
	}
}

func TestFetchedFullWarmMissesAndCallOwnership(t *testing.T) {
	var nilWarm *fetchedFullWarm
	nilWarm.join()
	if nilWarm.begin(t.TempDir()) || nilWarm.matches(t.TempDir()) {
		t.Fatal("nil handoff enabled")
	}
	a, b := &fetchedFullWarm{}, &fetchedFullWarm{}
	ctx := withFetchedFullWarm(context.Background(), a)
	if ctx.Value(fetchedFullWarmKey{}) != a || context.Background().Value(fetchedFullWarmKey{}) != nil {
		t.Fatal("handoff not call scoped")
	}
	if b.done != nil {
		t.Fatal("separate call changed")
	}
	dir := t.TempDir()
	if a.begin(dir) || a.done != nil {
		t.Fatal("missing memory must fall back synchronously")
	}
	if err := os.WriteFile(filepath.Join(dir, "memory-ranges"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	if a.begin(dir) || a.done != nil {
		t.Fatal("missing state must fall back synchronously")
	}
}

func TestFetchedFullWarmJoinIsCompletionBarrier(t *testing.T) {
	w := &fetchedFullWarm{done: make(chan struct{})}
	returned := make(chan struct{})
	go func() { w.join(); close(returned) }()
	select {
	case <-returned:
		t.Fatal("join released before full read")
	case <-time.After(15 * time.Millisecond):
	}
	close(w.done)
	select {
	case <-returned:
	case <-time.After(time.Second):
		t.Fatal("join never released")
	}
	w.join() // repeated error/success cleanup is safe
}
