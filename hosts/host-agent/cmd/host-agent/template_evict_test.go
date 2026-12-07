package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

func TestEvictTemplateDirRolloutAndMissingCache(t *testing.T) {
	old, oldRoot := casMat, dataRoot
	dataRoot = t.TempDir()
	defer func() { casMat = old; dataRoot = oldRoot }()
	for _, configured := range []bool{false, true} {
		for _, enabled := range []bool{false, true} {
			casMat = nil
			if configured {
				casMat = cas.NewMaterializer(nil, "", "")
			}
			dir := filepath.Join(t.TempDir(), "org__template")
			if err := os.MkdirAll(dir, 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "rootfs.ext4"), []byte("synthetic"), 0644); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				removed, err := evictTemplateDir(dir, enabled)
				if err != nil || !removed {
					t.Fatalf("configured=%v enabled=%v delivery=%d: %v %v", configured, enabled, i, removed, err)
				}
			}
		}
	}
}

func TestTemplateEvictDeferralIsNotAPage(t *testing.T) {
	if !isDeferredNotFailed("template.evict", "template.evict deferred: materialize in flight: context deadline exceeded") {
		t.Fatal("deferral would page")
	}
	if isDeferredNotFailed("template.evict", "permission denied") {
		t.Fatal("disk failure was suppressed")
	}
}

func TestTemplateEvictCancelledCommandLeavesCache(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "template")
	if err := os.Mkdir(dir, 0755); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := evictTemplateCommand(ctx, dir, false); err == nil {
		t.Fatal("cancelled command succeeded")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("cancelled command deleted cache:", err)
	}
}

func TestTemplateEvictTrashRecoveredAfterRestart(t *testing.T) {
	old, oldRoot := casMat, dataRoot
	defer func() { casMat = old; dataRoot = oldRoot }()
	dataRoot = t.TempDir()
	casMat = cas.NewMaterializer(nil, "", "")
	dir := filepath.Join(dataRoot, "templates", "synthetic")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "rootfs.ext4"), []byte("old"), 0644); err != nil {
		t.Fatal(err)
	}
	if removed, err := evictTemplateDir(dir, true); !removed || err != nil {
		t.Fatal(removed, err)
	}
	// New publication must survive deletion of the detached generation.
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	rootfs := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(rootfs, []byte("new"), 0644); err != nil {
		t.Fatal(err)
	}
	// The persistent queue alone is sufficient, without the in-memory kick.
	if n := sweepJailTrash(); n != 1 {
		t.Fatalf("deleted %d tombstones, want 1", n)
	}
	if b, err := os.ReadFile(rootfs); err != nil || string(b) != "new" {
		t.Fatalf("new publication changed: %q %v", b, err)
	}
}

func TestTemplateEvictCommandReportsItsWaitForAWriter(t *testing.T) {
	defer func(old func(string, bool) (bool, error)) { evictTemplateDirFn = old }(evictTemplateDirFn)
	busy := 3
	evictTemplateDirFn = func(string, bool) (bool, error) {
		if busy > 0 {
			busy--
			return false, nil
		}
		return true, nil
	}
	waited, err := evictTemplateCommand(context.Background(), "/synthetic/templates/org__template", true)
	if err != nil {
		t.Fatal(err)
	}
	if waited < 200*time.Millisecond || deferredMs(waited) < 200 {
		t.Fatalf("waited %s (deferredMs %d) behind 3 busy looks at a 100 ms tick", waited, deferredMs(waited))
	}
	evictTemplateDirFn = func(string, bool) (bool, error) { return true, nil }
	if waited, err := evictTemplateCommand(context.Background(), "/synthetic/templates/org__template", true); err != nil || waited != 0 || deferredMs(waited) != 0 {
		t.Fatalf("an idle dir reported a wait: %s %v", waited, err)
	}
	if deferredMs(time.Microsecond) != 1 {
		t.Fatal("a wait under 1 ms reads as none")
	}
}
