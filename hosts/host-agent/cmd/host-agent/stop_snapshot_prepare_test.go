package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func prepareTestMeta(t *testing.T) (string, []byte) {
	t.Helper()
	dir := t.TempDir()
	raw := []byte(`{"cpu":4,"ram_mb":8192,"tap":"pt-tap-2","unknown":{"preserve":true}}`)
	if err := os.WriteFile(filepath.Join(dir, "stop-meta.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	return dir, raw
}

func assertPreparedOriginal(t *testing.T, dir string, raw []byte) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, "stop-meta.json"))
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("original changed: %s %v", got, err)
	}
}

func assertNoPreparedFiles(t *testing.T, dir string) {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "stop-meta.json.new.*"))
	if err != nil || len(files) != 0 {
		t.Fatalf("leaked replacements %v %v", files, err)
	}
}

func TestPreparedStopSnapDoesNotConsumeUntilPublished(t *testing.T) {
	dir, raw := prepareTestMeta(t)
	p, err := prepareConsumedStopSnap(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer p.discard()
	assertPreparedOriginal(t, dir, raw)
	info, err := os.Stat(p.tmp)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("private file permission: %v %v", info, err)
	}
	undo, err := p.publish()
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "stop-meta.json"))
	if err != nil || !strings.Contains(string(got), `"disk_only":true`) || !strings.Contains(string(got), `"unknown":{"preserve":true}`) {
		t.Fatalf("bad publication: %s %v", got, err)
	}
	assertNoPreparedFiles(t, dir)
	if err := undo(); err != nil {
		t.Fatal(err)
	}
	assertPreparedOriginal(t, dir, raw)
}

func TestPendingStopSnapFailureJoinsAndDiscardsWithoutConsuming(t *testing.T) {
	dir, raw := prepareTestMeta(t)
	started, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	pending := startStopSnapPreparation(func() (*preparedStopSnap, error) {
		close(started)
		<-release
		defer close(finished)
		return prepareConsumedStopSnap(dir)
	})
	<-started
	assertPreparedOriginal(t, dir, raw)
	// A failed network exits through discard, even when preparation is still
	// waiting. This join must complete before the caller drops its lifecycle lock.
	discarded := make(chan struct{})
	go func() { pending.discard(); close(discarded) }()
	select {
	case <-discarded:
		t.Fatal("discard returned before preparation")
	default:
	}
	close(release)
	<-discarded
	select {
	case <-finished:
	default:
		t.Fatal("writer outlived cleanup")
	}
	assertPreparedOriginal(t, dir, raw)
	assertNoPreparedFiles(t, dir)
	pending.discard() // cleanup is safe more than once
}

func TestPendingStopSnapPublishesOnlyAfterPreparation(t *testing.T) {
	dir, raw := prepareTestMeta(t)
	release := make(chan struct{})
	pending := startStopSnapPreparation(func() (*preparedStopSnap, error) { <-release; return prepareConsumedStopSnap(dir) })
	defer pending.discard()
	assertPreparedOriginal(t, dir, raw)
	close(release)
	undo, err := pending.publish()
	if err != nil {
		t.Fatal(err)
	}
	if err := undo(); err != nil {
		t.Fatal(err)
	}
	assertPreparedOriginal(t, dir, raw)
	assertNoPreparedFiles(t, dir)
}

func TestPendingStopSnapPreparationErrorsPropagateAndCleanUp(t *testing.T) {
	boom := errors.New("writeback failed")
	p := startStopSnapPreparation(func() (*preparedStopSnap, error) { return nil, boom })
	if undo, err := p.publish(); undo != nil || !errors.Is(err, boom) {
		t.Fatalf("undo=%v err=%v", undo != nil, err)
	}
	p.discard()
	for _, raw := range []string{"null", "not-json", "[]"} {
		dir, _ := prepareTestMeta(t)
		if err := os.WriteFile(filepath.Join(dir, "stop-meta.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		p := prepareConsumedStopSnapAsync(dir)
		if _, err := p.publish(); err == nil {
			t.Fatalf("accepted %q", raw)
		}
		p.discard()
		assertPreparedOriginal(t, dir, []byte(raw))
		assertNoPreparedFiles(t, dir)
	}
}

func TestPreparedStopSnapRenameFailureLeavesOriginalAndCleansTemp(t *testing.T) {
	dir, raw := prepareTestMeta(t)
	p, err := prepareConsumedStopSnap(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Rename onto a directory fails without changing the actual stop-meta file.
	p.path = filepath.Join(dir, "blocked")
	if err := os.Mkdir(p.path, 0700); err != nil {
		t.Fatal(err)
	}
	if undo, err := p.publish(); err == nil || undo != nil {
		t.Fatalf("undo=%v err=%v", undo != nil, err)
	}
	p.discard()
	assertPreparedOriginal(t, dir, raw)
	assertNoPreparedFiles(t, dir)
}

func TestResumeStagesPrivatelyBeforeNetworkAndPublishesAfterIt(t *testing.T) {
	body := funcBody(t, readSource(t, "pause.go"), "func loadAndResumeLocked(")
	prep := strings.Index(body, "pendingConsume := prepareConsumedStopSnapAsync(snapDir)")
	cleanup := strings.Index(body, "defer pendingConsume.discard()")
	network := strings.Index(body, "prepareTapNetwork(sandboxID,")
	publish := strings.Index(body, "pendingConsume.publish()")
	launch := strings.Index(body, "cmd, err = pre.release(args)")
	if !(prep >= 0 && prep < cleanup && cleanup < network && network < publish && publish < launch) {
		t.Fatalf("prepare/cleanup/network/publish/launch=%d/%d/%d/%d/%d", prep, cleanup, network, publish, launch)
	}
}
