package main

import (
	"context"
	"io"
	"os"
	"path/filepath"
)

// fetchedFullWarm is owned by one start, never by a sandbox-global cache. Its
// reader holds the exact private materialized inode across publication renames.
// The caller joins before releasing its lifecycle fence on EVERY exit; a paused
// restore also joins before releasing the vCPUs. Other fetch callers stay sync.
type fetchedFullWarm struct {
	done chan struct{}
	info os.FileInfo
}
type fetchedFullWarmKey struct{}

func withFetchedFullWarm(ctx context.Context, w *fetchedFullWarm) context.Context {
	return context.WithValue(ctx, fetchedFullWarmKey{}, w)
}

func (w *fetchedFullWarm) join() {
	if w != nil && w.done != nil {
		<-w.done
	}
}

// begin opens both readers before publication can move their paths. Failure is
// a miss: the existing synchronous full warm remains the fallback.
func (w *fetchedFullWarm) begin(snapDir string) bool {
	if w == nil || w.done != nil {
		return false
	}
	f, err := os.Open(filepath.Join(snapDir, "memory-ranges"))
	if err != nil {
		return false
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		return false
	}
	state, err := os.Open(filepath.Join(snapDir, "state.json"))
	if err != nil {
		f.Close()
		return false
	}
	w.info, w.done = info, make(chan struct{})
	go func() {
		defer close(w.done)
		defer state.Close()
		defer f.Close()
		if _, ok := warmDataExtents(f, info.Size()); !ok {
			_, _ = f.Seek(0, io.SeekStart)
			_, _ = io.Copy(io.Discard, f)
		}
		_, _ = io.Copy(io.Discard, state)
	}()
	return true
}

func (w *fetchedFullWarm) matches(snapDir string) bool {
	if w == nil || w.done == nil {
		return false
	}
	info, err := os.Lstat(filepath.Join(snapDir, "memory-ranges"))
	return err == nil && info.Mode().IsRegular() && os.SameFile(w.info, info) && w.info.Size() == info.Size() && w.info.ModTime() == info.ModTime()
}
