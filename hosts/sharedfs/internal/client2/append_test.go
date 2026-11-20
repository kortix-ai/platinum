package client2

import (
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Duplicate O_APPEND record (swarm s1-lease): a conditional append publish
// commits but its response is lost (request timeout -> EIO, outcome unknown).
// The bytes stay dirty in the client; the next close finds the version moved
// (by our own commit), rebases and appends them AGAIN. Layer: client2
// (fileData.publish / rebaseAppend); metad's idempotency record would answer a
// resend of the same request id, but the client abandons the id on timeout and
// re-sends the bytes as a new request.
// Fixed: the timed-out request is resent with its own id first (resolveUnknown).
func TestAppendAfterUnknownOutcomeNoDuplicate(t *testing.T) {
	_, _, mk := realPair(t, func(c *metad.Config) {})
	// Set before Start: the client's loops read ReqTimeout from then on.
	c := mkWith(t, mk, "appender", func(c *Config) { c.ReqTimeout = 300 * time.Millisecond })
	f, _, e := c.Create(wire2.RootIno, "log", 0o644, false, false)
	if e != 0 {
		t.Fatal(e)
	}
	f.Close()
	app := func(line string) {
		f, e := c.OpenIno(f.Ino, true)
		if e != 0 {
			t.Fatal(e)
		}
		f.Append([]byte(line))
		f.Close()
	}
	app("a\n")
	c.testDropPublish.Store(true)
	app("b\n") // commits; the client sees EIO
	app("c\n")
	other := mk("reader")
	in, e := other.Lookup(wire2.RootIno, "log")
	if e != 0 {
		t.Fatal(e)
	}
	rf, _ := other.OpenIno(in.Ino, false)
	b, _, _ := rf.ReadAll()
	rf.Close()
	if n := strings.Count(string(b), "b\n"); n != 1 {
		t.Fatalf("log = %q: record b appears %d times", b, n)
	}
}
