package client2

import (
	"fmt"
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An append whose server goes away between its commit and its answer, or
// whose round cannot reach the server at all, is never answered EIO: either
// the client re-sends under the same request id once the server is back
// and returns the real result, or it answers "outcome unknown" (ETIMEDOUT),
// and in every case the record ends up in the file exactly once (a later
// round sends bytes still pending; a resend finds the first copy's record).
// Both append paths: server-assigned offsets (OAppend, a file within the
// inline limit) and the conditional publish (a file past it, chunks first).
// Swarm k10k-on-1 (metads killed mid-run): 8 appends answered EIO although
// they committed.
func TestAppendOutcomeAcrossServerLoss(t *testing.T) {
	for _, big := range []bool{false, true} {
		for _, fault := range []string{"reply-lost-restart", "down-then-back", "down-past-deadline"} {
			name := fmt.Sprintf("big=%v/%s", big, fault)
			t.Run(name, func(t *testing.T) {
				e := newCasEnv(t)
				c := e.client("A", "", false, 1500*time.Millisecond)
				f, _, errno := c.Create(wire2.RootIno, "log", 0o644, false, false)
				if errno != 0 {
					t.Fatal(errno)
				}
				ino := f.Ino
				if big { // past the inline limit: rounds are conditional publishes of chunks
					if e := f.Append([]byte(strings.Repeat("x", wire2.InlineMax+100) + ";")); e != 0 {
						t.Fatal(e)
					}
				}
				if e := f.Close(); e != 0 {
					t.Fatal(e)
				}
				// refused: the write itself failed (it could not read the
				// file's state with the server away): nothing was taken
				refused := map[string]bool{}
				app := func(rec string) syscall.Errno {
					f, e := c.OpenIno(ino, true)
					if e != 0 {
						refused[rec] = true
						return e
					}
					if e = f.Append([]byte(rec)); e != 0 {
						refused[rec] = true
					}
					if e2 := f.Close(); e == 0 {
						e = e2
					}
					return e
				}
				if e := app("r0;"); e != 0 {
					t.Fatal(e)
				}
				// the appender opens the file and its copy is current before
				// the fault (an open while metad is away is refused: no bytes
				// taken, nothing to test), so the fault hits the append round
				af, errno := c.OpenIno(ino, true)
				if errno != 0 {
					t.Fatal(errno)
				}
				back := make(chan struct{})
				switch fault {
				case "reply-lost-restart":
					// the round commits; its answer is lost; metad dies
					// before anything is resent
					c.testDropPublish.Store(true)
					go func() {
						defer close(back)
						for c.testDropPublish.Load() {
							time.Sleep(time.Millisecond)
						}
						e.restart()
					}()
				case "down-then-back":
					e.stop()
					go func() {
						defer close(back)
						time.Sleep(400 * time.Millisecond)
						e.startAgain()
					}()
				case "down-past-deadline":
					e.stop()
					close(back)
				}
				got := af.Append([]byte("r1;"))
				if got != 0 {
					refused["r1;"] = true
				}
				if e2 := af.Close(); got == 0 {
					got = e2
				}
				<-back
				if fault == "down-past-deadline" {
					time.Sleep(200 * time.Millisecond)
					e.startAgain()
				}
				t.Logf("%s: append answered %v (%d), write refused %v", name, got, got, refused["r1;"])
				if refused["r1;"] {
					t.Fatalf("the write itself was refused: the round under test never ran")
				}
				switch {
				case got == syscall.EIO:
					t.Fatalf("append answered EIO")
				case fault == "down-past-deadline" && got != syscall.ETIMEDOUT:
					t.Fatalf("append with the server down past its deadline answered %v, want ETIMEDOUT", got)
				case fault != "down-past-deadline" && got != 0:
					t.Fatalf("append answered %v: the server came back inside the deadline, want the real result", got)
				}
				// back: once the client has reconnected (its backoff may
				// outlast one request deadline), the next append also sends
				// whatever is still pending
				waitUntil(t, 10*time.Second, func() bool {
					_, e := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
					return e == 0
				})
				if e := app("r2;"); e != 0 {
					t.Fatalf("next append: %v", e)
				}
				rf, errno := e.client("R", "", false, 3*time.Second).OpenIno(ino, false)
				if errno != 0 {
					t.Fatal(errno)
				}
				data, _, _ := rf.ReadAll()
				rf.Close()
				for _, rec := range []string{"r0;", "r1;", "r2;"} {
					want := 1
					if refused[rec] {
						want = 0
					}
					if n := strings.Count(string(data), rec); n != want {
						t.Fatalf("record %s present %d times, want %d (refused %v): %q", rec, n, want, refused[rec], data[max(0, len(data)-40):])
					}
				}
			})
		}
	}
}

// stop: metad dies (connections drop, listeners close: connection refused)
// and stays down until startAgain.
func (e *casEnv) stop() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.s.Close()
}

func (e *casEnv) startAgain() {
	e.mu.Lock()
	defer e.mu.Unlock()
	for {
		ol, err1 := net.Listen("tcp", e.ol)
		hl, err2 := net.Listen("tcp", e.hl)
		if err1 == nil && err2 == nil {
			e.start(ol, hl)
			return
		}
		if ol != nil {
			ol.Close()
		}
		if hl != nil {
			hl.Close()
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func waitUntil(t *testing.T, d time.Duration, f func() bool) {
	t.Helper()
	for end := time.Now().Add(d); !f(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("condition not met in %v", d)
		}
	}
}

// A file past the inline limit appends by conditional publish, which
// uploads chunks first. With the client's own metad killed, the upload goes
// to another metad of the set (chunks are content addressed; reads fall
// back across metads) and the append commits there: the caller gets the
// real result, not EIO (swarm k10k-on-1: "publish upload: connection
// refused" while a metad was down).
func TestAppendUploadFailsOverToAnotherMetad(t *testing.T) {
	kv := metad.NewMemKV()
	var ops, htp []string
	var srv []*metad.Server
	ids := []*tlsPair{testTLS(t), testTLS(t)} // SFS_TEST_TLS: each metad its own identity
	for i := 0; i < 2; i++ {
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
		ids[i].server(&cfg)
		s, err := metad.New(cfg, kv)
		if err != nil {
			t.Fatal(err)
		}
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		s.Serve(s.WrapTLS(ol, hl))
		srv = append(srv, s)
		ops, htp = append(ops, ol.Addr().String()), append(htp, hl.Addr().String())
	}
	t.Cleanup(func() {
		for _, s := range srv {
			s.Close()
		}
	})
	mk := func(id string, o, h []string) *Client {
		c, err := New(Config{Metad: strings.Join(o, ","), HTTP: strings.Join(h, ","), Vol: "fo", Cache: t.TempDir(), ID: id, Mountpoint: "/x", ReqTimeout: 2 * time.Second,
			TLS: pinsOf(ids...)})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	c := mk("A", ops, htp)
	f, _, errno := c.Create(wire2.RootIno, "log", 0o644, false, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	ino := f.Ino
	f.Append([]byte(strings.Repeat("x", wire2.InlineMax+100) + ";"))
	if e := f.Close(); e != 0 {
		t.Fatal(e)
	}
	srv[0].Close() // the client's metad (first in its list) is killed
	f, errno = c.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	f.Append([]byte("r1;"))
	if e := f.Close(); e != 0 {
		t.Fatalf("append with its metad killed answered %v, want 0 (another metad is up)", e)
	}
	rf, errno := mk("R", ops[1:], htp[1:]).OpenIno(ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	data, _, _ := rf.ReadAll()
	rf.Close()
	if n := strings.Count(string(data), "r1;"); n != 1 || len(data) != wire2.InlineMax+101+3 {
		t.Fatalf("r1 present %d times, %d bytes", n, len(data))
	}
}
