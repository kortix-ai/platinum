package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// The CP sends the off-by-default switch on the command or heartbeat. Older
// control planes omit it; older agents ignore it and retain their old behavior.
func evictTemplateDir(dir string, serialize bool) (bool, error) {
	if serialize && casMat != nil {
		removed, err := casMat.EvictDir(dir, filepath.Join(dataRoot, jailTrashDirName))
		if removed {
			kickJailTrash()
		}
		return removed, err
	}
	err := os.RemoveAll(dir)
	return err == nil, err
}

// evictTemplateDirFn is evictTemplateDir; tests replace it to hold a writer.
var evictTemplateDirFn = evictTemplateDir

// Commands wait on busy writers for at most 100s, below their 120s visibility.
// Heartbeats use the nonwaiting helper so a download cannot hide host health.
// The duration is how long the eviction waited for a writer: 0 when the
// directory was idle at the first look. The command reports it (deferredMs),
// and the control plane records it as a template_evict_deferred host event.
func evictTemplateCommand(ctx context.Context, dir string, serialize bool) (time.Duration, error) {
	ctx, cancel := context.WithTimeout(ctx, 100*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	var busySince time.Time
	waited := func() time.Duration {
		if busySince.IsZero() {
			return 0
		}
		return time.Since(busySince)
	}
	for {
		if err := ctx.Err(); err != nil {
			return waited(), fmt.Errorf("template.evict deferred: materialize in flight: %w", err)
		}
		removed, err := evictTemplateDirFn(dir, serialize)
		if err != nil {
			return waited(), err
		}
		if removed {
			return waited(), nil
		}
		if busySince.IsZero() {
			busySince = time.Now()
		}
		select {
		case <-ctx.Done():
			return waited(), fmt.Errorf("template.evict deferred: materialize in flight: %w", ctx.Err())
		case <-tick.C:
		}
	}
}

// deferredMs is a wait as the command result reports it: at least 1 ms for any
// wait, so a deferral never reads as none.
func deferredMs(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return max(1, d.Milliseconds())
}
