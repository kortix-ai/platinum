package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Cold hints: when a stop publishes a new snapshot generation, the memory
// chunks only the previous generation used are no longer referenced by this
// sandbox. Memory is most of what a stop writes, so telling the L2 nodes
// right away lets them evict those first instead of waiting a day for the
// control plane's liveset. A hint only reorders eviction on the node; it
// never deletes anything, and a chunk another manifest still uses comes back
// live on the next liveset.

// coldHintFile holds, in the jail, the distinct memory chunk SHAs of the last
// generation this host published, one per line.
const coldHintFile = ".l2-memory-chunks"

// uploadedChunks carries a finished upload's chunk lists from
// uploadVMDirToS3 to the code that publishes its refs, keyed by generation.
var uploadedChunks sync.Map // generation → uploadedChunkLists

type uploadedChunkLists struct{ memory, rootfs []string }

func rememberUploadedChunks(generation string, memory, rootfs []string) {
	if generation != "" && len(memory) > 0 {
		uploadedChunks.Store(generation, uploadedChunkLists{memory: memory, rootfs: rootfs})
	}
}

func takeUploadedChunks(generation string) (uploadedChunkLists, bool) {
	v, ok := uploadedChunks.LoadAndDelete(generation)
	if !ok {
		return uploadedChunkLists{}, false
	}
	return v.(uploadedChunkLists), true
}

// coldChunks is prev minus everything the new generation still references.
func coldChunks(prev []string, lists uploadedChunkLists) []string {
	keep := make(map[string]struct{}, len(lists.memory)+len(lists.rootfs))
	for _, sha := range lists.memory {
		keep[sha] = struct{}{}
	}
	for _, sha := range lists.rootfs {
		keep[sha] = struct{}{}
	}
	var cold []string
	for _, sha := range prev {
		if _, ok := keep[sha]; ok {
			continue
		}
		keep[sha] = struct{}{} // dedupe
		cold = append(cold, sha)
	}
	return cold
}

// publishColdHints runs after the control plane accepted the new refs: only
// then is the previous generation really superseded. It records the new
// memory list and sends the hints in the background, bounded, best-effort.
func publishColdHints(sandboxID, jailDir string, lists uploadedChunkLists) {
	path := filepath.Join(jailDir, coldHintFile)
	prevRaw, _ := os.ReadFile(path)
	cold := coldChunks(strings.Fields(string(prevRaw)), lists)

	seen := make(map[string]struct{}, len(lists.memory))
	var b strings.Builder
	for _, sha := range lists.memory {
		if _, ok := seen[sha]; ok {
			continue
		}
		seen[sha] = struct{}{}
		b.WriteString(sha)
		b.WriteByte('\n')
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err == nil {
		if err := os.Rename(tmp, path); err != nil {
			_ = os.Remove(tmp)
		}
	}
	if len(cold) == 0 || regionalCacheClient == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		marked, err := regionalCacheClient.Cold(ctx, cold)
		if err != nil {
			log.Printf("[host-agent] sandbox %s: L2 cold hints for %d chunks (marked %d): %v", sandboxID, len(cold), marked, err)
		}
	}()
}
