package client2

import (
	"bytes"
	"fmt"
	"math/rand"
	"net"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// metadSet: n metads on one store, each killable (listeners closed:
// connection refused, every connection dropped) and startable again on
// the same addresses and chunk directory.
type metadSet struct {
	t        *testing.T
	kv       metad.KV
	mu       sync.Mutex
	cfgs     []metad.Config
	srv      []*metad.Server
	ops, htp []string
}

func newMetadSet(t *testing.T, n int) *metadSet {
	return newMetadSetOn(t, n, metad.NewMemKV(), "sfstest")
}

// newMetadSetOn: the set on kv, under prefix.
func newMetadSetOn(t *testing.T, n int, kv metad.KV, prefix string) *metadSet {
	m := &metadSet{t: t, kv: kv}
	for i := 0; i < n; i++ {
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
		cfg.LeaseTTL, cfg.Cool = 2*time.Second, 500*time.Millisecond
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		m.cfgs = append(m.cfgs, cfg)
		m.srv = append(m.srv, nil)
		m.ops, m.htp = append(m.ops, ol.Addr().String()), append(m.htp, hl.Addr().String())
		m.serve(i, ol, hl)
	}
	t.Cleanup(func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, s := range m.srv {
			if s != nil {
				s.Close()
			}
		}
	})
	return m
}

func (m *metadSet) serve(i int, ol, hl net.Listener) {
	s, err := metad.New(m.cfgs[i], m.kv)
	if err != nil {
		m.t.Fatal(err)
	}
	s.Serve(ol, hl)
	m.srv[i] = s
}

func (m *metadSet) kill(i int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.srv[i].Close()
	m.srv[i] = nil
}

func (m *metadSet) start(i int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for {
		ol, err1 := net.Listen("tcp", m.ops[i])
		hl, err2 := net.Listen("tcp", m.htp[i])
		if err1 == nil && err2 == nil {
			m.serve(i, ol, hl)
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

func (m *metadSet) client(t *testing.T, id string) *Client {
	c, err := New(Config{Metad: strings.Join(m.ops, ","), HTTP: strings.Join(m.htp, ","), Vol: "rs", Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

// restartContent: writer w's version i (fresh chunks every version, so every
// fsync uploads; 2 MiB + a tail: three chunks).
func restartContent(w string, i int) []byte {
	b := make([]byte, 2<<20+4096+i)
	rand.New(rand.NewSource(int64(len(w))*7919 + int64(w[len(w)-1])*104729 + int64(i))).Read(b)
	copy(b, fmt.Sprintf("%s.%06d;", w, i))
	return b
}

// A metad killed and started again (systemctl restart), or killed while
// another metad of the list serves, under fsync-heavy load from two
// clients: no fsync or close fails and nothing answers EIO (chunk uploads
// and publishes wait for the store across the restart, as the ops
// connection does), and every acknowledged version is the file's content
// afterwards. Rig run: one guest fsync got EIO, "release ino=..: publish
// failed: 5", the chunk upload having given up ~2 ms after connection
// refused while the ops connection was still reconnecting.
//
// restart30s: metad away for twice ReqTimeout (15 s). Still never EIO; an
// op whose ops request waited past its deadline (ReqTimeout: an open's
// getattr, a write's quota check, a publish in shared mode after its upload
// waited out the restart) answers ETIMEDOUT, no sooner than ReqTimeout.
func TestFsyncAcrossMetadRestartNoEIO(t *testing.T) {
	for _, tc := range []struct {
		name      string
		n         int // metads in the list
		kill      []int
		down      time.Duration
		round     int
		timeoutOK bool // ETIMEDOUT after ReqTimeout is not a failure
	}{
		{"restart", 1, []int{0}, 3 * time.Second, 3, false},
		{"failover", 2, []int{0, 1}, 3 * time.Second, 4, false},
		{"restart30s", 1, []int{0}, 30 * time.Second, 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := newMetadSet(t, tc.n)
			a, b := m.client(t, "A"), m.client(t, "B")
			dir, errno := a.LibMkdir(wire2.RootIno, "d")
			if errno != 0 {
				t.Fatal(errno)
			}
			type rec struct {
				c       *Client
				ino     uint64
				acked   int  // last version whose open, write, fsync and close all returned 0
				lastBad bool // a later try failed: the content may be that try's
			}
			var mu sync.Mutex
			recs := map[string]*rec{}
			var fails []string
			fsyncs, timeouts := 0, 0
			stop := make(chan struct{})
			var wg sync.WaitGroup
			for ci, c := range []*Client{a, b} {
				for w := 0; w < 4; w++ {
					name := fmt.Sprintf("c%dw%d", ci, w)
					f, _, errno := c.Create(dir, name, 0o644, true, false)
					if errno != 0 {
						t.Fatal(errno)
					}
					if e := f.Close(); e != 0 {
						t.Fatal(e)
					}
					r := &rec{c: c, ino: f.Ino, acked: -1}
					recs[name] = r
					wg.Add(1)
					go func() {
						defer wg.Done()
						for i := 0; ; i++ {
							select {
							case <-stop:
								return
							default:
							}
							t0 := time.Now()
							step := "open"
							f, e := c.OpenIno(r.ino, true)
							if e == 0 {
								if step, e = "write", f.Truncate(0); e == 0 {
									e = f.WriteAt(restartContent(name, i), 0)
								}
								if e == 0 {
									step, e = "fsync", f.Fsync()
								}
								if e2 := f.Close(); e == 0 && e2 != 0 {
									step, e = "close", e2
								}
							}
							mu.Lock()
							switch {
							case e == 0:
								r.acked, r.lastBad = i, false
								fsyncs++
							case tc.timeoutOK && e == syscall.ETIMEDOUT && time.Since(t0) >= 15*time.Second:
								r.lastBad = r.lastBad || step != "open"
								timeouts++
							default:
								r.lastBad = true
								fails = append(fails, fmt.Sprintf("%s v%d %s: %v after %v", name, i, step, e, time.Since(t0).Round(time.Millisecond)))
							}
							mu.Unlock()
						}
					}()
				}
			}
			time.Sleep(500 * time.Millisecond)
			for r := 0; r < tc.round; r++ {
				i := tc.kill[r%len(tc.kill)]
				m.kill(i)
				t.Logf("metad %d killed", i)
				time.Sleep(tc.down)
				m.start(i)
				t.Logf("metad %d started", i)
				time.Sleep(time.Second)
			}
			close(stop)
			wg.Wait()
			mu.Lock()
			defer mu.Unlock()
			t.Logf("%d acked fsyncs, %d failed, %d ETIMEDOUT past ReqTimeout", fsyncs, len(fails), timeouts)
			for _, f := range fails {
				t.Errorf("failed: %s", f)
			}
			// every acked version is the content, read by the other client
			for name, r := range recs {
				if r.acked < 0 {
					t.Errorf("%s: nothing acked", name)
					continue
				}
				if r.lastBad {
					continue // the last try failed: its partial data may be there
				}
				other := b
				if r.c == b {
					other = a
				}
				var e error
				for try := 0; try < 50; try++ { // the other client sees it once the event lands
					f, errno := other.OpenIno(r.ino, false)
					if errno != 0 {
						t.Fatalf("%s: open: %v", name, errno)
					}
					data, _, rerr := f.ReadAll()
					f.Close()
					if rerr != 0 {
						e = fmt.Errorf("read: %v", rerr)
					} else if bytes.Equal(data, restartContent(name, r.acked)) {
						e = nil
						break
					} else {
						e = fmt.Errorf("content %q (%d bytes), want v%d", data[:min(len(data), 16)], len(data), r.acked)
					}
					time.Sleep(100 * time.Millisecond)
				}
				if e != nil {
					t.Errorf("%s: %v", name, e)
				}
			}
			// Enough to show the writers ran through the outage; a slow
			// runner manages far fewer during a 30 s outage.
			if fsyncs < 10 {
				t.Errorf("only %d acked fsyncs", fsyncs)
			}
		})
	}
}
