package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSharedfsLostOpsCountsRecentRecordsInBothSlots(t *testing.T) {
	root := t.TempDir()
	write := func(rel, body string, age time.Duration) {
		p := filepath.Join(root, rel)
		os.MkdirAll(filepath.Dir(p), 0o700)
		os.WriteFile(p, []byte(body), 0o600)
		at := time.Now().Add(-age)
		os.Chtimes(p, at, at)
	}
	write("vol_a/cache/lost/lost-1.jsonl", "{}\n{}\n", time.Minute)
	write("vol_a/b/cache/lost/lost-2.jsonl", "{}\n", time.Hour)
	write("vol_b/cache/lost/lost-3.jsonl", "{}\n{}\n{}\n", 48*time.Hour) // older than the window
	if n := sharedfsLostOps(root, time.Now().Add(-sharedfsLostWindow)); n != 3 {
		t.Fatalf("lost ops = %d, want 3", n)
	}
}

func TestSharedfsRestartsCountOnlyStartsAfterTheFirst(t *testing.T) {
	sharedfsHealthMu.Lock()
	sharedfsSeen, sharedfsRestarts = map[string]bool{}, nil
	sharedfsHealthMu.Unlock()
	sharedfsNoteStart("v1") // first start: not a restart
	sharedfsNoteServing("v2")
	sharedfsNoteStart("v2") // v2 was serving: its client died
	sharedfsNoteStart("v1")
	sharedfsNoteStopped("v1") // detached on purpose (a resume reattaches)
	sharedfsNoteStart("v1")   // a fresh start, not a restart
	sharedfsHealthMu.Lock()
	n := len(sharedfsRestarts)
	sharedfsHealthMu.Unlock()
	if n != 2 {
		t.Fatalf("restarts = %d, want 2", n)
	}
}

func TestSharedfsMetadUp(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if !sharedfsMetadUp("127.0.0.1:1, " + l.Addr().String()) {
		t.Fatal("a listening address in the list is not up")
	}
	if sharedfsMetadUp("127.0.0.1:1") || sharedfsMetadUp("") {
		t.Fatal("no listening address is up")
	}
}
