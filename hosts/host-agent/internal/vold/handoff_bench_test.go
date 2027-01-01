//go:build linux

package vold

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	mrand "math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// rttCP is the test control plane with a round trip per call, as the
// hosts see the real one.
type rttCP struct {
	*idxCP
	rtt time.Duration
}

func (c *rttCP) BeginIntent(ctx context.Context, r IntentReq) (Intent, error) {
	time.Sleep(2 * c.rtt)
	return c.idxCP.BeginIntent(ctx, r)
}

func (c *rttCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	time.Sleep(4 * c.rtt)
	return c.idxCP.SubmitCommit(ctx, r)
}

// TestCheckpointHandoffBench times a checkpoint handoff against real S3: a
// writer saves GiB of fresh data in one commit, then a daemon with a cold
// cache (another host: its own L1 and S3 client) opens a fresh mount of
// that commit and reads the data back in order, as a new sandbox reading a
// just-written file does. Set PT_VOLD_HANDOFF_BENCH=1 and the PT_S3_* keys;
// TMPDIR should be on the data disk. Everything goes under
// <PT_S3_PREFIX>/vvh-<random>/ and is removed after.
// PT_VOLD_HANDOFF_GIB (1), _RUNS (3), _RTT_MS (14, the control plane round
// trip), _READY_MS (0: the guest reads as soon as the mount opens).
func TestCheckpointHandoffBench(t *testing.T) {
	if os.Getenv("PT_VOLD_HANDOFF_BENCH") == "" {
		t.Skip("set PT_VOLD_HANDOFF_BENCH=1")
	}
	cfg := pts3.FromEnv()
	if !cfg.Enabled() {
		t.Fatal("PT_S3_* not set")
	}
	gib := benchEnvInt("PT_VOLD_HANDOFF_GIB", 1)
	runs := benchEnvInt("PT_VOLD_HANDOFF_RUNS", 3)
	rtt := time.Duration(benchEnvInt("PT_VOLD_HANDOFF_RTT_MS", 14)) * time.Millisecond
	ready := time.Duration(benchEnvInt("PT_VOLD_HANDOFF_READY_MS", 0)) * time.Millisecond
	var tag [4]byte
	_, _ = rand.Read(tag[:])
	root := "vvh-" + hex.EncodeToString(tag[:])
	if p := os.Getenv("PT_S3_PREFIX"); p != "" {
		root = p + "/" + root
	}
	client := func() *pts3.Client {
		c, err := pts3.New(cfg)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	wc := client()
	t.Cleanup(func() { removePrefix(t, wc, root+"/") })
	store := func(c *pts3.Client) *volimg.S3Store {
		return volimg.NewS3Store(volimg.S3Config{Client: c.Mc(), Bucket: c.Bucket(), Root: root + "/vol", Parallelism: 64, BlockCache: -1})
	}
	objs := &memObjects{m: map[string][]byte{}}
	size := (gib + 1) << 30
	w := benchDaemon(t, filepath.Join(t.TempDir(), "w"), store(wc), objs)
	cp := &rttCP{idxCP: &idxCP{fastCP: newFastCP(), indexed: map[string]IndexReport{}}, rtt: rtt}
	w.cfg.CP = cp
	wm := benchMount(t, w, size, EmptyImage(size), CommitRef{})
	wm.startBootTrace() // as a fresh open of a whole volume does
	ctx := context.Background()
	buf := make([]byte, BlockSize)
	rng := mrand.New(mrand.NewPCG(1, 2))
	for run := range runs {
		for off := int64(0); off < gib<<30; off += BlockSize {
			for i := 0; i < len(buf); i += 8 {
				v := rng.Uint64()
				for k := 0; k < 8; k++ {
					buf[i+k] = byte(v >> (8 * k))
				}
			}
			if err := wm.writeAt(ctx, buf, off); err != nil {
				t.Fatal(err)
			}
		}
		e := takeEpoch(t, wm)
		t0 := time.Now()
		res, err := wm.commitEpoch(w.lane(ctx, "c/"+wm.key()), e)
		save := time.Since(t0)
		if err != nil {
			t.Fatalf("commit: %v", err)
		}
		wm.trace.wg.Wait()
		ref := *res.Ref
		t.Logf("run %d save: %d MiB in %s (%.0f MB/s)", run, gib<<10, save.Round(time.Millisecond), float64(gib<<30)/save.Seconds()/1e6)

		// Another host: its own cache, client and data dir; the image's
		// description comes from the control plane (here: copied).
		r := benchDaemon(t, filepath.Join(t.TempDir(), "r"), store(client()), objs)
		for _, sub := range []string{"images", "maps"} {
			ents, _ := os.ReadDir(filepath.Join(w.cfg.DataDir, sub))
			for _, de := range ents {
				b, _ := os.ReadFile(filepath.Join(w.cfg.DataDir, sub, de.Name()))
				_ = os.WriteFile(filepath.Join(r.cfg.DataDir, sub, de.Name()), b, 0o600)
			}
		}
		img := wm.ls.Load().base.Clone()
		rm := benchMount(t, r, size, img, ref)
		t1 := time.Now()
		rm.startBootTrace()
		time.Sleep(ready)
		rd := benchSeqRead(t, rm, gib<<30, 512<<10, 4)
		t.Logf("run %d load: %d MiB in %s after %s (%.0f MB/s), %d cold reads; open->read done %s",
			run, gib<<10, rd.Round(time.Millisecond), ready, float64(gib<<30)/rd.Seconds()/1e6, rm.coldReads.Load(), time.Since(t1).Round(time.Millisecond))
		rm.closeTrace()
		rm.trace.wg.Wait()
		r.cancel()
	}
}

func benchEnvInt(k string, d int64) int64 {
	if v, err := strconv.ParseInt(os.Getenv(k), 10, 64); err == nil && v > 0 {
		return v
	}
	return d
}

func benchDaemon(t *testing.T, dir string, st BlockStore, objs ObjectStore) *Daemon {
	t.Helper()
	d, err := New(Config{DataDir: dir, L1Dir: filepath.Join(dir, "l1"), L1MaxBytes: 64 << 30, Backend: "ublk", Parallelism: 64,
		Store: st, Objects: objs, Index: fakeIndex{pageBytes: 64}, Lane: volimg.WithLane, Format: volimg.WithFormat, Progress: volimg.WithProgress})
	if err != nil {
		t.Fatal(err)
	}
	d.idxManual = true
	t.Cleanup(d.cancel)
	return d
}

func benchMount(t *testing.T, d *Daemon, size int64, base *ImageMap, ref CommitRef) *Mount {
	t.Helper()
	mdir := filepath.Join(d.cfg.DataDir, "mounts", "m")
	if err := os.MkdirAll(mdir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := d.newMount(mdir)
	m.st = mountState{MountID: "vm_vvh", OrgID: "org", VolumeID: "vol_vvh", Generation: 1, NextEpoch: 2, DevID: -1,
		Epochs: []epochRec{{E: 1, State: epActive}}, MountedCommit: ref, BaseRef: ref, BaseCommitID: ref.CommitID}
	m.st.Policy.InlineMeta, m.st.Policy.AsyncIndex = true, true
	e, err := openEpoch(mdir, 1, size)
	if err != nil {
		t.Fatal(err)
	}
	m.ls.Store(&layerSet{active: e, base: base})
	t.Cleanup(m.baseWG.Wait)
	return m
}

// benchSeqRead reads n bytes from offset 0 in req-byte requests, qd at a
// time in order (a guest's readahead keeps a few in flight), checks each
// block against its sha, and returns how long it took.
func benchSeqRead(t *testing.T, m *Mount, n, req int64, qd int) time.Duration {
	t.Helper()
	base := m.ls.Load().base
	var next atomic.Int64
	var wg sync.WaitGroup
	var bad atomic.Int64
	t0 := time.Now()
	blocks := make([][]byte, n/BlockSize)
	for i := range blocks {
		blocks[i] = make([]byte, BlockSize)
	}
	for range qd {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				off := next.Add(req) - req
				if off >= n {
					return
				}
				blk := off / BlockSize
				in := off % BlockSize
				if err := m.readAt(context.Background(), blocks[blk][in:in+req], off); err != nil {
					t.Errorf("read %d: %v", off, err)
					return
				}
			}
		}()
	}
	wg.Wait()
	el := time.Since(t0)
	for i, b := range blocks {
		if sum(b) != base.At(int64(i)) {
			bad.Add(1)
		}
	}
	if bad.Load() > 0 {
		t.Fatalf("%d blocks read back wrong", bad.Load())
	}
	return el
}

func removePrefix(t *testing.T, c *pts3.Client, prefix string) {
	ctx := context.Background()
	ch := make(chan minio.ObjectInfo)
	go func() {
		defer close(ch)
		for o := range c.Mc().ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
			if o.Err == nil {
				ch <- o
			}
		}
	}()
	var errs []string
	for e := range c.Mc().RemoveObjects(ctx, c.Bucket(), ch, minio.RemoveObjectsOptions{}) {
		errs = append(errs, e.ObjectName)
	}
	left := 0
	for o := range c.Mc().ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
		if o.Err == nil {
			left++
		}
	}
	for try := 0; left > 0 && try < 5; try++ {
		time.Sleep(2 * time.Second)
		ch := make(chan minio.ObjectInfo)
		go func() {
			defer close(ch)
			for o := range c.Mc().ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
				if o.Err == nil {
					ch <- o
				}
			}
		}()
		for e := range c.Mc().RemoveObjects(ctx, c.Bucket(), ch, minio.RemoveObjectsOptions{}) {
			errs = append(errs, e.ObjectName)
		}
		left = 0
		for o := range c.Mc().ListObjects(ctx, c.Bucket(), minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
			if o.Err == nil {
				left++
			}
		}
	}
	sort.Strings(errs)
	t.Logf("cleanup %s: left=%d errors=%d", prefix, left, len(errs))
}

// TestCheckpointHandoffS3Probe times 1 MiB block PUTs and GETs through the
// volume store at each width in PT_VOLD_HANDOFF_PROBE (e.g. 32,64,128): the
// ceilings the handoff's two halves run against.
func TestCheckpointHandoffS3Probe(t *testing.T) {
	widths := os.Getenv("PT_VOLD_HANDOFF_PROBE")
	if widths == "" {
		t.Skip("set PT_VOLD_HANDOFF_PROBE")
	}
	cfg := pts3.FromEnv()
	var tag [4]byte
	_, _ = rand.Read(tag[:])
	root := "vvh-" + hex.EncodeToString(tag[:])
	if p := os.Getenv("PT_S3_PREFIX"); p != "" {
		root = p + "/" + root
	}
	c, err := pts3.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { removePrefix(t, c, root+"/") })
	n := int(benchEnvInt("PT_VOLD_HANDOFF_PROBE_N", 1024))
	for _, ws := range strings.Split(widths, ",") {
		width, _ := strconv.Atoi(ws)
		pc, _ := pts3.New(cfg)
		st := volimg.NewS3Store(volimg.S3Config{Client: pc.Mc(), Bucket: pc.Bucket(), Root: root + "/vol", Parallelism: width, BlockCache: -1})
		shas := make([]string, n)
		run := func(op string, fn func(i int, buf []byte) error) {
			lat := make([]time.Duration, n)
			var next atomic.Int64
			var wg sync.WaitGroup
			t0 := time.Now()
			for range width {
				wg.Add(1)
				go func() {
					defer wg.Done()
					buf := make([]byte, BlockSize)
					for {
						i := int(next.Add(1) - 1)
						if i >= n {
							return
						}
						s := time.Now()
						if err := fn(i, buf); err != nil {
							t.Errorf("%s %d: %v", op, i, err)
						}
						lat[i] = time.Since(s)
					}
				}()
			}
			wg.Wait()
			el := time.Since(t0)
			slices.Sort(lat)
			t.Logf("%s x%d width %d: %s, %.0f MB/s, p50 %s p99 %s max %s", op, n, width, el.Round(time.Millisecond),
				float64(n)*BlockSize/el.Seconds()/1e6, lat[n/2].Round(time.Millisecond), lat[n*99/100].Round(time.Millisecond), lat[n-1].Round(time.Millisecond))
		}
		run("PUT", func(i int, buf []byte) error {
			if _, err := rand.Read(buf); err != nil {
				return err
			}
			h, _, err := st.PutFresh(context.Background(), "org", buf)
			shas[i] = h
			return err
		})
		gc, _ := pts3.New(cfg)
		gst := volimg.NewS3Store(volimg.S3Config{Client: gc.Mc(), Bucket: gc.Bucket(), Root: root + "/vol", Parallelism: width, BlockCache: -1})
		run("GET", func(i int, _ []byte) error {
			_, err := gst.Get(context.Background(), "org", shas[i])
			return err
		})
	}
}
