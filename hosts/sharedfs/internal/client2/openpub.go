package client2

import "time"

// Open-file publish. A file is published at close and fsync (close-to-open),
// so what a program writes to a file it keeps open (a simulation's
// trajectory and log, a training run's metrics) used to reach no other mount
// until the program ended, hours later for a long run, and was all held
// dirty in this host's cache meanwhile. Here a file still open for writing
// that has stayed dirty for openPubAfter is published in the background, as
// a kernel writes back dirty pages after a while, so other mounts see it
// grow within a few seconds. Close and fsync are unchanged.
//
// Only files with at most openPubMaxChunks dirty chunks: a publish holds the
// file while it uploads, and a large streaming write (a tarball, a dd) would
// stall on it; those are published at close as before.
//
// An append or a save without an answer is asked for again here too, also when
// its file is closed by then: metad remembers for a limited time only what it did
// (metad TrimOps). Nobody waits for the answer of a closed file, so each time it
// does not come the next try waits longer. Of such a file nothing else is saved
// here: another mount may have saved it since (lateclose.go).

const (
	openPubAfter     = 2 * time.Second
	openPubMaxChunks = 32 // 32 MiB of dirty data
	askAgainMax      = time.Minute
)

func (c *Client) openPublisher() {
	t := time.NewTicker(openPubAfter / 2)
	defer t.Stop()
	type turn struct {
		since time.Time // seen dirty while open for writing, or without an answer
		wait  time.Duration
	}
	turns := map[*fileData]turn{}
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
		}
		c.mu.Lock()
		files := make([]*fileData, 0, len(c.files))
		for _, fd := range c.files {
			files = append(files, fd)
		}
		c.mu.Unlock()
		now := time.Now()
		seen := make(map[*fileData]turn, len(turns))
		for _, fd := range files {
			fd.mu.Lock()
			ask, out := fd.asks()
			all := fd.writers > 0 && len(fd.dirty) <= openPubMaxChunks
			due := (all || ask) && fd.isDirty() && !fd.lost && !fd.gone && !fd.pubRunning && !out && !fd.leaving(nil)
			fd.mu.Unlock()
			if !due {
				continue
			}
			w, ok := turns[fd]
			if !ok {
				w = turn{now, openPubAfter}
			}
			if now.Sub(w.since) < w.wait {
				seen[fd] = w
				continue
			}
			save := fd.publish
			if !all {
				save = fd.askAgain
			}
			if errno := save(); errno != 0 {
				c.vlogf("open publish ino=%d: %v", fd.ino, errno)
				if !all {
					w = turn{time.Now(), min(2*w.wait, askAgainMax)}
				}
				seen[fd] = w // open: try again next tick
			}
		}
		turns = seen
	}
}
