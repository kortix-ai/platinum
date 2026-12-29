package client2

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// away is a client's way to the chunk store. While on, it answers that a chunk
// is not there.
type away struct {
	http.RoundTripper
	on   atomic.Bool
	hits atomic.Int64
}

func (a *away) RoundTrip(r *http.Request) (*http.Response, error) {
	if a.on.Load() && strings.HasPrefix(r.URL.Path, "/chunk/") && r.Method == "GET" {
		a.hits.Add(1)
		return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("")), Request: r, Header: http.Header{}}, nil
	}
	return a.RoundTripper.RoundTrip(r)
}

// mkAway is another client of the service of mk's.
func mkAway(t *testing.T, mk func(string) *Client, id string) (*Client, *away) {
	t.Helper()
	c0 := mk(id + "-probe")
	c, err := New(Config{Metad: c0.cfg.Metad, HTTP: c0.cfg.HTTP, Vol: c0.cfg.Vol, Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	aw := &away{RoundTripper: c.st.hc.Transport}
	c.st.hc.Transport = aw
	c.cfg.ReqTimeout = 500 * time.Millisecond // an answer that is lost
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c, aw
}

// Bytes appended while an append is on its way are laid behind that one once it
// is committed. If that fails they must stay pending, whatever the program does
// next. They used to be dropped: the next fsync had nothing to send, and
// reported success.
func TestBytesAppendedMeanwhileStayPending(t *testing.T) {
	for _, late := range []bool{false, true} { // the append's answer is lost, and it is asked again
		for _, then := range []string{"fsync", "read", "write", "truncate", "append"} {
			name := "answered, then " + then
			if late {
				name = "answer lost, then " + then
			}
			t.Run(name, func(t *testing.T) {
				a, _, mk := realPair(t, nil)
				b, store := mkAway(t, mk, "appender")
				b.noMerge.Store(true) // appended bytes are laid on the last piece of the file, not beside it
				ino := create(t, a, "f")
				base := rnd(int(cs) + 5000)
				writeAll(t, a, ino, 0, base)
				waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
				fb, _ := b.file(ino)
				first, second, theirs := rnd(100), rnd(70), rnd(300)
				appendTo := func(p []byte) {
					if _, err := fb.appendWrite(p); err != nil {
						t.Error(err)
					}
				}
				appendTo(first)
				writeAll(t, a, ino, int64(len(base)), theirs) // so the last piece is another one now
				want := bytes.Join([][]byte{base, theirs, first, second}, nil)
				b.testDropPublish.Store(late)
				testBeforeShared = func(c *Client, _ []uint64) {
					if c == b { // the first append is about to go out
						testBeforeShared = nil
						appendTo(second)
					}
				}
				defer func() { testBeforeShared = nil }()
				store.on.Store(true)
				if late {
					if errno := fb.publish(); errno == 0 {
						t.Fatal("the append's answer was not lost")
					}
				}
				if errno := fb.publish(); errno != 0 {
					t.Errorf("the committed append reports %v", errno)
				}
				if store.hits.Load() == 0 {
					t.Fatal("nothing was fetched: the test did not make it fail")
				}
				store.on.Store(false)
				switch then {
				case "read":
					got := make([]byte, len(second))
					if n, err := fb.read(got, int64(len(want)-len(second))); err != nil || !bytes.Equal(got[:n], second) {
						t.Errorf("a read does not find the appended bytes (%d, %v)", n, err)
					}
				case "write":
					p := rnd(10)
					copy(want[7:], p)
					if _, err := fb.write(p, 7); err != nil {
						t.Fatal(err)
					}
				case "truncate":
					want = append(want, make([]byte, 50)...)
					if err := fb.truncate(int64(len(want))); err != nil {
						t.Fatal(err)
					}
				case "append":
					p := rnd(10)
					want = append(want, p...)
					appendTo(p)
				}
				if errno := fb.publish(); errno != 0 {
					t.Fatal(errno)
				}
				got := readAll(t, mk("c"), "f")
				if !bytes.Equal(got, want) {
					t.Fatalf("the file has %d bytes, want %d; the second append is in it: %v", len(got), len(want), bytes.Contains(got, second))
				}
			})
		}
	}
}

// The same where the appended bytes go out as a publish (more than one append
// takes), and the version to publish them on cannot be fetched.
func TestAppendAfterAFailedRebaseIsNotDropped(t *testing.T) {
	for _, then := range []string{"fsync", "read, then fsync", "write, then fsync", "append, then fsync"} {
		t.Run(then, func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			b, store := mkAway(t, mk, "appender")
			ino := create(t, a, "f")
			base := rnd(int(cs) + 5000)
			writeAll(t, a, ino, 0, base)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
			fb, _ := b.file(ino)
			ours := rnd(appendChunkMax + 1000)
			if _, err := fb.appendWrite(ours); err != nil {
				t.Fatal(err)
			}
			theirs := rnd(300)
			writeAll(t, a, ino, int64(len(base)), theirs)
			want := append(append(append([]byte(nil), base...), theirs...), ours...)

			store.on.Store(true)
			fb.mu.Lock()
			errno := fb.publishLocked()
			fb.mu.Unlock()
			if errno == 0 {
				t.Fatal("the publish went through: the test did not make it fail")
			}
			store.on.Store(false)
			switch then {
			case "read, then fsync":
				if _, err := fb.read(make([]byte, 100), 0); err != nil {
					t.Fatal(err)
				}
			case "write, then fsync":
				p := rnd(10)
				copy(want[7:], p)
				if _, err := fb.write(p, 7); err != nil {
					t.Fatal(err)
				}
			case "append, then fsync":
				p := rnd(10)
				want = append(want, p...)
				if _, err := fb.appendWrite(p); err != nil {
					t.Fatal(err)
				}
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatalf("second publish: %v", errno)
			}
			for _, c := range []*Client{mk("c"), a, b} {
				waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) })
			}
		})
	}
}
