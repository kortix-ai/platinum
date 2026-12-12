package client2

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// TestBulkCreatePg: one writer creates many 100 KB files in one directory of
// a volume with a quota, 4 more mounts idle, against a Postgres store
// (SFS_PG=dsn, through a latency proxy for a remote database).
func TestBulkCreatePg(t *testing.T) {
	dsn := os.Getenv("SFS_PG_BULK")
	if dsn == "" {
		t.Skip("needs SFS_PG_BULK")
	}
	n := 10000
	if s := os.Getenv("SFS_BULK_N"); s != "" {
		n, _ = strconv.Atoi(s)
	}
	kv, err := metad.OpenKV("pg", dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = fmt.Sprintf("bulk%d", time.Now().UnixNano()), t.TempDir(), false
	if err := metad.SetQuota(kv, cfg.Prefix, "bv", 100<<30); err != nil {
		t.Fatal(err)
	}
	s, err := metad.New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	defer s.Close()
	mk := func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "bv", Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return c
	}
	w := mk("writer")
	defer w.Close()
	var idle []*Client
	for i := 0; i < 4; i++ {
		c := mk(fmt.Sprintf("idle%d", i))
		defer c.Close()
		idle = append(idle, c)
	}
	dir, errno := w.LibMkdir(1, "bulk")
	if errno != 0 {
		t.Fatal(errno)
	}
	data := make([]byte, 100<<10)
	var done, fails atomic.Int64
	stop := make(chan struct{})
	t0 := time.Now()
	go func() {
		tk := time.NewTicker(5 * time.Second)
		defer tk.Stop()
		last := int64(0)
		for {
			select {
			case <-stop:
				return
			case <-tk.C:
			}
			st := s.Stats()
			b, _ := json.Marshal(map[string]any{"live": st["live"], "quota": st["ops"].(map[string]metad.OpStatsOut)["quota"], "txn": st["txn"], "pg": st["pg"]})
			d := done.Load()
			t.Logf("t=%v done=%d (+%d/5s) fails=%d %s", time.Since(t0).Round(time.Second), d, d-last, fails.Load(), b)
			last = d
			// an idle mount's mkdir in the root
			go func(i int64) {
				ts := time.Now()
				_, e := idle[i%4].LibMkdir(1, fmt.Sprintf("idle-%d", i))
				t.Logf("idle mkdir: %v in %v", e, time.Since(ts).Round(time.Millisecond))
			}(d)
		}
	}()
	for i := 0; i < n; i++ {
		ts := time.Now()
		rand.Read(data[:64])
		if _, e := w.LibCreateFile(dir, fmt.Sprintf("f%05d", i), data); e != 0 {
			fails.Add(1)
			t.Logf("create %d: %v after %v", i, e, time.Since(ts).Round(time.Millisecond))
			if fails.Load() > 20 {
				break
			}
			continue
		}
		done.Add(1)
	}
	// every create committed at metad: the other mounts list them all
	for {
		all, _, _, errno := idle[0].readdirPlus(dir)
		if errno == 0 && len(all) >= int(done.Load()) {
			break
		}
		if time.Since(t0) > 20*time.Minute {
			t.Fatalf("listing: %d of %d names after %v (errno %v)", len(all), done.Load(), time.Since(t0), errno)
		}
		time.Sleep(100 * time.Millisecond)
	}
	close(stop)
	el := time.Since(t0)
	t.Logf("created %d of %d in %v (%.1f files/s), %d failures", done.Load(), n, el.Round(time.Millisecond), float64(done.Load())/el.Seconds(), fails.Load())
	if fails.Load() > 0 {
		t.Fatalf("%d creates failed", fails.Load())
	}
}
