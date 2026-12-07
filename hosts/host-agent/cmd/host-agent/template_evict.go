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

// Commands wait on busy writers for at most 100s, below their 120s visibility.
// Heartbeats use the nonwaiting helper so a download cannot hide host health.
func evictTemplateCommand(ctx context.Context, dir string, serialize bool) error {
	ctx, cancel := context.WithTimeout(ctx, 100*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("template.evict deferred: materialize in flight: %w", err)
		}
		removed, err := evictTemplateDir(dir, serialize)
		if err != nil {
			return err
		}
		if removed {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("template.evict deferred: materialize in flight: %w", ctx.Err())
		case <-tick.C:
		}
	}
}
