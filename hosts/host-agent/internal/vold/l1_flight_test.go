//go:build linux

package vold

import (
	"bytes"
	"context"
	"log"
	"os"
	"testing"
)

// onLog runs what a test wants to happen while the code writes a log line.
type onLog func()

func (f onLog) Write(p []byte) (int, error) { f(); return len(p), nil }

// A reader looks whether a block is there, and then whether another reader is
// fetching it. A fetch that ends between the two has stored the block, so the
// reader takes that one and does not fetch it again.
func TestL1FetchEndsBetweenAReadersTwoLooks(t *testing.T) {
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	raw := bytes.Repeat([]byte{6}, BlockSize)
	for _, many := range []bool{false, true} {
		dir := t.TempDir()
		sha := storeTorn(t, dir, raw)
		rebootHost(t, dir)
		l := openScanned(t, dir)
		fetches := 0
		fetch := func(context.Context) ([]byte, error) { fetches++; return raw, nil }
		// The first look finds the torn block, takes it out and says so in the
		// log. The other reader's whole fetch happens there.
		other := true
		log.SetOutput(onLog(func() {
			if other {
				other = false
				if _, err := l.Ensure(context.Background(), "org", sha, fetch); err != nil {
					t.Error(err)
				}
			}
		}))
		if many {
			for _, r := range l.EnsureMany(context.Background(), "org", []string{sha}, func(_ context.Context, idx []int, done func(int, []byte, error)) {
				for _, i := range idx {
					fetches++
					done(i, raw, nil)
				}
			}) {
				if r.Err != nil {
					t.Error(r.Err)
				}
			}
		} else if _, err := l.Ensure(context.Background(), "org", sha, fetch); err != nil {
			t.Error(err)
		}
		log.SetOutput(os.Stderr)
		if other || fetches != 1 || !l.Has("org", sha) {
			t.Errorf("many=%v: %d fetches (the other reader ran: %v), in the cache: %v; want one fetch", many, fetches, !other, l.Has("org", sha))
		}
	}
}
