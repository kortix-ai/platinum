package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestJuiceFSClosureAdmissionDrainsAndRestartRetains(t *testing.T) {
	old := juicefsClosureAdmissionRoot
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.closed = false
	juicefsClosureAdmission.active = 0
	t.Cleanup(func() { juicefsClosureAdmissionRoot = old; juicefsClosureAdmission.closed = false })
	leave, e := juicefsClosureAdmissionBegin()
	if e != nil {
		t.Fatal(e)
	}
	done := make(chan error, 1)
	go func() { done <- juicefsCloseClosureAdmissionFence() }()
	select {
	case <-done:
		t.Fatal("fence did not drain admission")
	case <-time.After(20 * time.Millisecond):
	}
	leave()
	if e := <-done; e != nil {
		t.Fatal(e)
	}
	if _, e := juicefsClosureAdmissionBegin(); e == nil {
		t.Fatal("closed fence admitted work")
	}
	juicefsClosureAdmission.closed = false
	// This test intentionally simulates a new process; ordinary loading after
	// any activity is rejected so it cannot discard same-process contributions.
	juicefsClosureAdmission.Lock()
	delete(juicefsClosureAdmission.activity, juicefsClosureAdmissionRoot)
	juicefsClosureAdmission.initializedRoot = ""
	juicefsClosureAdmission.Unlock()
	if e := juicefsLoadClosureAdmissionFence(); e != nil || !juicefsClosureAdmission.closed {
		t.Fatal("restart reopened durable fence", e)
	}
	if _, e := os.Stat(filepath.Join(juicefsClosureAdmissionRoot, "closed")); e != nil {
		t.Fatal(e)
	}
}

func TestJuiceFSClosureAdmissionIgnoresAtomicTempFiles(t *testing.T) {
	old := juicefsClosureAdmissionRoot
	juicefsClosureAdmissionRoot = t.TempDir()
	t.Cleanup(func() { juicefsClosureAdmissionRoot = old })
	if err := os.MkdirAll(juicefsClosureAdmissionOwnersRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsClosureAdmissionMarkerPath(), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	owner := juicefsClosureAdmissionOwner{Owner: "closure_owner_a", Token: "token-a", MarkerIncarnation: strings.Repeat("a", 64)}
	if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath(owner.Owner), owner); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionOwnersRoot(), "closure_owner_a.json.crash.tmp"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < juicefsClosureAdmissionMaxRecords+10; i++ {
		if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionOwnersRoot(), "junk-"+strconv.Itoa(i)+".tmp"), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(juicefsClosureAdmissionRetirementsRoot(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionRetirementsRoot(), "retirement.json.crash.tmp"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < juicefsClosureAdmissionMaxRecords+10; i++ {
		if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionRetirementsRoot(), "junk-"+strconv.Itoa(i)+".tmp"), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.initializedRoot = ""
	juicefsClosureAdmission.closed = false
	juicefsClosureAdmission.Unlock()
	if err := juicefsLoadClosureAdmissionFence(); err != nil {
		t.Fatal(err)
	}
	if !juicefsClosureAdmission.closed {
		t.Fatal("owner reload did not preserve closed fence")
	}
	if err := juicefsRetireClosureAdmissionOwner(owner.Owner, owner.Token); err != nil {
		t.Fatal(err)
	}
	leave, err := juicefsClosureAdmissionBegin()
	if err != nil {
		t.Fatalf("exact owner release did not reopen admission: %v", err)
	}
	leave()
	if err := juicefsCloseClosureAdmissionOwner("closure_owner_b", "token-b"); err != nil {
		t.Fatalf("new owner acquisition was blocked by temp files: %v", err)
	}
}

func TestJuiceFSClosureAdmissionStartupOrderingGuard(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	lock, load := strings.Index(s, "acquireSingletonLock()"), strings.Index(s, "juicefsLoadClosureAdmissionFence()")
	if lock < 0 || load < 0 || lock > load {
		t.Fatal("closure fence must load after singleton acquisition")
	}
	if strings.Contains(s[load-80:load+180], "log.Fatalf(\"[juicefs] closure admission fence") {
		t.Fatal("corrupt closure fence must not kill host startup")
	}
}

func TestJuiceFSClosureAdmissionCloseSerializesAgainstRelease(t *testing.T) {
	oldRoot, oldHook := juicefsClosureAdmissionRoot, juicefsClosureAdmissionAfterMemoryClose
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.pins = false, nil
	juicefsClosureAdmission.Unlock()
	entered, unblock := make(chan struct{}), make(chan struct{})
	juicefsClosureAdmissionAfterMemoryClose = func() { close(entered); <-unblock }
	t.Cleanup(func() { juicefsClosureAdmissionRoot, juicefsClosureAdmissionAfterMemoryClose = oldRoot, oldHook })
	closeDone := make(chan error, 1)
	go func() { closeDone <- juicefsCloseClosureAdmissionOwner("absence_round_attempt", "token-a") }()
	<-entered
	releaseDone := make(chan error, 1)
	go func() { releaseDone <- juicefsReleaseClosureAdmissionOwner("closure_one", "token-c") }()
	select {
	case err := <-releaseDone:
		t.Fatalf("release crossed in-progress close: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	close(unblock)
	if err := <-closeDone; err != nil {
		t.Fatal(err)
	}
	if err := <-releaseDone; err == nil {
		t.Fatal("unknown owner release accepted")
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("close/release interleaving reopened admission")
	}
}

func TestJuiceFSClosureAdmissionTokenOnlyRestartAndMarkerFailureFailClosed(t *testing.T) {
	oldRoot, oldOpen := juicefsClosureAdmissionRoot, juicefsClosureAdmissionOpenMarker
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed = false
	juicefsClosureAdmission.Unlock()
	juicefsClosureAdmissionOpenMarker = func(string, int, os.FileMode) (*os.File, error) { return nil, errors.New("marker fsync fixture") }
	t.Cleanup(func() { juicefsClosureAdmissionRoot, juicefsClosureAdmissionOpenMarker = oldRoot, oldOpen })
	if err := juicefsCloseClosureAdmissionOwner("closure_one", "token-one"); err == nil {
		t.Fatal("marker failure accepted")
	}
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed = false
	juicefsClosureAdmission.Unlock()
	if err := juicefsLoadClosureAdmissionFence(); err == nil {
		t.Fatal("token-only restart reopened admission")
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("token-only restart admitted mutation")
	}
}

func TestJuiceFSClosureAdmissionLegacyMarkerSurvivesNewOwnerRelease(t *testing.T) {
	old := juicefsClosureAdmissionRoot
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed = true
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsClosureAdmissionRoot = old
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed = false
		juicefsClosureAdmission.Unlock()
	})
	if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionRoot, "closed"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("new owner release cleared legacy fence")
	}
	if _, err := juicefsClosureAdmissionReadOwner("legacy"); err != nil {
		t.Fatal("legacy ownership was not retained")
	}
}

func TestJuiceFSClosureAdmissionReleaseRetriesOwnerDirectorySync(t *testing.T) {
	oldRoot, oldSync := juicefsClosureAdmissionRoot, juicefsClosureAdmissionSync
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.pins = false, nil
	juicefsClosureAdmission.Unlock()
	failed := false
	juicefsClosureAdmissionSync = func(path string) error {
		if path == juicefsClosureAdmissionOwnersRoot() && !failed {
			failed = true
			return errors.New("owners sync fixture")
		}
		return juicefsClosureAdmissionSyncDir(path)
	}
	t.Cleanup(func() {
		juicefsClosureAdmissionRoot, juicefsClosureAdmissionSync = oldRoot, oldSync
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed = false
		juicefsClosureAdmission.Unlock()
	})
	if err := juicefsCloseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_one", "token-one"); err == nil {
		t.Fatal("owners sync failure accepted")
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatalf("exact release replay did not finish sync: %v", err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatalf("repeated exact release did not replay: %v", err)
	}
}

func TestJuiceFSClosureAdmissionCloseRefusesNestedAndTimeoutRetainsFence(t *testing.T) {
	oldRoot, oldDeadline := juicefsClosureAdmissionRoot, juicefsClosureAdmissionDrainDeadline
	juicefsClosureAdmissionRoot, juicefsClosureAdmissionDrainDeadline = t.TempDir(), 15*time.Millisecond
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active = false, 0
	t.Cleanup(func() {
		juicefsClosureAdmissionRoot, juicefsClosureAdmissionDrainDeadline = oldRoot, oldDeadline
		juicefsClosureAdmission.closed = false
	})
	leave, _ := juicefsClosureAdmissionBegin()
	done := make(chan error, 1)
	go func() { done <- juicefsCloseClosureAdmissionFence() }()
	time.Sleep(3 * time.Millisecond)
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("nested admission entered after closure")
	}
	if err := <-done; err == nil {
		t.Fatal("undrained closure succeeded")
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("timeout reopened fence")
	}
	leave()
}

func TestJuiceFSClosureAdmissionRejectsSymlinkMarker(t *testing.T) {
	old := juicefsClosureAdmissionRoot
	root := t.TempDir()
	juicefsClosureAdmissionRoot = root
	juicefsClosureAdmission.closed = false
	t.Cleanup(func() { juicefsClosureAdmissionRoot = old; juicefsClosureAdmission.closed = false })
	if err := os.Symlink("elsewhere", filepath.Join(root, "closed")); err != nil {
		t.Fatal(err)
	}
	if err := juicefsLoadClosureAdmissionFence(); err == nil {
		t.Fatal("symlink marker accepted")
	}
}

func TestJuiceFSClosureAdmissionOwnersRetainFenceAndPins(t *testing.T) {
	old := juicefsClosureAdmissionRoot
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsClosureAdmissionRoot = old
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
		juicefsClosureAdmission.Unlock()
	})
	if err := juicefsCloseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner("absence_round_attempt", "token-two"); err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("closure_one", "token-one"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureAdmissionBegin(); err == nil {
		t.Fatal("closure release reopened another owner's absence fence")
	}
	unpin, err := juicefsClosureAdmissionPin("absence_round_attempt", "token-two")
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsReleaseClosureAdmissionOwner("absence_round_attempt", "token-two"); err == nil {
		t.Fatal("pinned absence owner released during consumer")
	}
	unpin()
	if err := juicefsReleaseClosureAdmissionOwner("absence_round_attempt", "token-two"); err != nil {
		t.Fatal(err)
	}
	if leave, err := juicefsClosureAdmissionBegin(); err != nil {
		t.Fatalf("final owner release did not reopen: %v", err)
	} else {
		leave()
	}
}
