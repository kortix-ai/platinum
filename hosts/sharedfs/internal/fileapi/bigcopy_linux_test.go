package fileapi

import (
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A big copy through the file API (the drive converter's path) must not fill
// metad's memory: neither the page cache of the writer's cache files and the
// chunk store (charged to metad's cgroup with its heap) nor the heap held by
// chunk uploads in flight. Small ops meanwhile keep their latency.
//
// SFS_BIGCOPY_MB sizes the big file (default 512), SFS_BIGCOPY_SMALL the
// concurrent 128 MiB copies beside it (default 3). Each copy is paced at
// SFS_BIGCOPY_RATE MiB/s (default 40; the converter reads drives through
// their gateway) so the latency probe measures memory, not a saturated CPU.
func TestBigCopyBoundedMemory(t *testing.T) {
	if testing.Short() {
		t.Skip("writes about 1 GiB")
	}
	bigMB := envInt("SFS_BIGCOPY_MB", 512)
	nSmall := envInt("SFS_BIGCOPY_SMALL", 3)
	rate := int64(envInt("SFS_BIGCOPY_RATE", 40)) << 20

	// a peer that acks every replica PUT after 60 ms: chunk PUTs then take
	// as long as with -durability peer or s3, so uploads pile up as in prod
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		time.Sleep(60 * time.Millisecond)
	}))
	defer peer.Close()
	chunks, cache := t.TempDir(), t.TempDir()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync, cfg.Peer = "sfstest", chunks, true, peer.URL
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	r := &rig{t: t, ops: ol.Addr().String(), http: hl.Addr().String()}
	r.api, err = New(Config{Metad: r.ops, MetadHTTP: r.http, Token: testToken, Cache: cache, Idle: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	r.srv = httptest.NewServer(r.api.Handler())
	defer func() { r.srv.Close(); r.api.Close(); s.Close() }()

	if st := r.put("probe", "/seed", []byte("x"), nil); st.status/100 != 2 {
		t.Fatalf("seed: %d %s", st.status, st.body)
	}
	m := r.mount("probe", "probe-mount", nil)

	// latency probe: a metad lookup and a small file API write, back to back
	var lat struct {
		sync.Mutex
		lookup, put []time.Duration
	}
	probe := func(stop <-chan struct{}) {
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			t0 := time.Now()
			m.LibServerLookup(wire2.RootIno, "seed")
			d1 := time.Since(t0)
			t0 = time.Now()
			r.put("probe", "/p"+strconv.Itoa(i%50), []byte("hello"), nil)
			d2 := time.Since(t0)
			lat.Lock()
			lat.lookup, lat.put = append(lat.lookup, d1), append(lat.put, d2)
			lat.Unlock()
			time.Sleep(5 * time.Millisecond)
		}
	}
	report := func(what string) (time.Duration, time.Duration) {
		lat.Lock()
		defer lat.Unlock()
		l50, l99 := pct(lat.lookup, 50), pct(lat.lookup, 99)
		p50, p99 := pct(lat.put, 50), pct(lat.put, 99)
		t.Logf("%s: lookup p50 %v p99 %v, small put p50 %v p99 %v (%d probes)", what, l50, l99, p50, p99, len(lat.lookup))
		lat.lookup, lat.put = nil, nil
		return l99, p99
	}

	stop := make(chan struct{})
	go probe(stop)
	time.Sleep(2 * time.Second)
	close(stop)
	baseL, baseP := report("idle")

	// samplers: resident page cache of the writer's cache files and of the
	// chunk store (mincore), and the process's heap
	var peakCache, peakChunks, peakHeap atomic.Int64
	var peakCg, peakCgFile, peakCgDirty, peakCgAnon atomic.Int64
	cg := cgroupDir()
	sampStop := make(chan struct{})
	var sampWG sync.WaitGroup
	sampWG.Add(1)
	go func() {
		defer sampWG.Done()
		var ms runtime.MemStats
		for {
			select {
			case <-sampStop:
				return
			case <-time.After(100 * time.Millisecond):
			}
			setMax(&peakCache, residentUnder(cache))
			setMax(&peakChunks, residentUnder(chunks))
			runtime.ReadMemStats(&ms)
			setMax(&peakHeap, int64(ms.HeapInuse))
			if cg != "" {
				st := cgroupStat(cg)
				setMax(&peakCg, st["current"])
				setMax(&peakCgFile, st["file"])
				setMax(&peakCgDirty, st["file_dirty"]+st["file_writeback"])
				setMax(&peakCgAnon, st["anon"])
			}
		}
	}()

	stop = make(chan struct{})
	go probe(stop)
	t0 := time.Now()
	var wg sync.WaitGroup
	copyOne := func(vol, path string, size int64, seed uint64) {
		defer wg.Done()
		if st, body := putStream(r, vol, path, size, seed, rate); st/100 != 2 {
			t.Errorf("copy %s: %d %s", path, st, body)
		}
	}
	wg.Add(1 + nSmall)
	go copyOne("big", "/big.bin", int64(bigMB)<<20, 1)
	for i := 0; i < nSmall; i++ {
		go copyOne("big", fmt.Sprintf("/s%d.bin", i), 128<<20, uint64(100+i))
	}
	wg.Wait()
	el := time.Since(t0)
	close(stop)
	close(sampStop)
	sampWG.Wait()
	cpL, cpP := report("during copy")
	total := int64(bigMB)<<20 + int64(nSmall)*128<<20
	t.Logf("copied %d MiB in %v (%.0f MiB/s)", total>>20, el.Round(time.Millisecond), float64(total>>20)/el.Seconds())
	t.Logf("peak resident: writer cache files %d MiB, chunk store %d MiB; peak heap in use %d MiB",
		peakCache.Load()>>20, peakChunks.Load()>>20, peakHeap.Load()>>20)

	if cg != "" {
		// the whole cgroup (all of it when the test runs in its own scope)
		t.Logf("cgroup %s peaks: memory.current %d MiB, file %d MiB, dirty+writeback %d MiB, anon %d MiB",
			cg, peakCg.Load()>>20, peakCgFile.Load()>>20, peakCgDirty.Load()>>20, peakCgAnon.Load()>>20)
	}

	// the copy is whole
	st := r.do("GET", "big", "stat", url.Values{"path": {"/big.bin"}}, nil)
	if e, _ := st.json(t)["entry"].(map[string]any); st.status != 200 || e == nil || int64(e["size"].(float64)) != int64(bigMB)<<20 {
		t.Fatalf("stat big: %d %s", st.status, st.body)
	}
	rd := r.do("GET", "big", "read", url.Values{"path": {"/big.bin"}, "off": {strconv.Itoa(bigMB<<20 - 4096)}, "len": {"4096"}}, nil)
	want := make([]byte, 4096)
	io.ReadFull(&genReader{seed: 1, off: int64(bigMB)<<20 - 4096, n: 4096}, want)
	if rd.status != 200 || string(rd.body) != string(want) {
		t.Fatalf("read back the tail of big: %d, %d bytes", rd.status, len(rd.body))
	}

	// the page cache a copy leaves behind is bounded by a window per
	// write, not by the file's size
	if got := peakCache.Load(); got > 128<<20 {
		t.Errorf("writer cache files held %d MiB of page cache (bound 128)", got>>20)
	}
	if got := peakChunks.Load(); got > 128<<20 {
		t.Errorf("chunk store held %d MiB of page cache (bound 128)", got>>20)
	}
	if raceOn {
		return // heap and latency are the race detector's, not ours
	}
	// chunk uploads in flight hold at most putWidth chunks per writer
	if got := peakHeap.Load(); got > 512<<20 {
		t.Errorf("heap in use reached %d MiB (bound 512)", got>>20)
	}
	if lim := max(20*baseL, 50*time.Millisecond); cpL > lim {
		t.Errorf("lookup p99 %v during the copy (idle %v)", cpL, baseL)
	}
	if lim := max(20*baseP, 200*time.Millisecond); cpP > lim {
		t.Errorf("small put p99 %v during the copy (idle %v)", cpP, baseP)
	}
}

// cgroupDir: this process's cgroup v2 directory ("" if none).
func cgroupDir() string {
	b, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return ""
	}
	for _, ln := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if p, ok := strings.CutPrefix(ln, "0::"); ok {
			d := filepath.Join("/sys/fs/cgroup", p)
			if _, err := os.Stat(filepath.Join(d, "memory.stat")); err == nil {
				return d
			}
		}
	}
	return ""
}

// cgroupStat: memory.stat of cg, and memory.current as "current".
func cgroupStat(cg string) map[string]int64 {
	out := map[string]int64{}
	if b, err := os.ReadFile(filepath.Join(cg, "memory.current")); err == nil {
		out["current"], _ = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	}
	b, _ := os.ReadFile(filepath.Join(cg, "memory.stat"))
	for _, ln := range strings.Split(string(b), "\n") {
		if k, v, ok := strings.Cut(ln, " "); ok {
			out[k], _ = strconv.ParseInt(v, 10, 64)
		}
	}
	return out
}

func envInt(k string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return def
}

func setMax(a *atomic.Int64, v int64) {
	for {
		cur := a.Load()
		if v <= cur || a.CompareAndSwap(cur, v) {
			return
		}
	}
}

func pct(ds []time.Duration, p int) time.Duration {
	if len(ds) == 0 {
		return 0
	}
	s := append([]time.Duration(nil), ds...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	return s[min(len(s)-1, len(s)*p/100)]
}

// residentUnder: bytes of the regular files under dir that sit in the page
// cache (mincore of each file's mapping).
func residentUnder(dir string) int64 {
	var total int64
	pg := int64(os.Getpagesize())
	filepath.Walk(dir, func(p string, fi os.FileInfo, err error) error {
		if err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		b, err := unix.Mmap(int(f.Fd()), 0, int(fi.Size()), unix.PROT_READ, unix.MAP_SHARED)
		if err != nil {
			return nil
		}
		defer unix.Munmap(b)
		vec := make([]byte, (fi.Size()+pg-1)/pg)
		if _, _, e := unix.Syscall(unix.SYS_MINCORE, uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)), uintptr(unsafe.Pointer(&vec[0]))); e != 0 {
			return nil
		}
		for _, v := range vec {
			if v&1 != 0 {
				total += pg
			}
		}
		return nil
	})
	return total
}

// genReader: n pseudo-random bytes from offset off of the stream seed names
// (xorshift per 8 bytes, keyed by position: no two chunks dedupe).
type genReader struct {
	seed   uint64
	off, n int64
	rate   int64 // bytes/s (0 = unpaced)
	t0     time.Time
}

func (g *genReader) Read(p []byte) (int, error) {
	if g.n <= 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > g.n {
		p = p[:g.n]
	}
	if g.rate > 0 {
		if g.t0.IsZero() {
			g.t0 = time.Now()
		}
		if ahead := time.Duration(float64(g.off)/float64(g.rate)*1e9) - time.Since(g.t0); ahead > 0 {
			time.Sleep(ahead)
		}
	}
	var w [8]byte
	for i := 0; i < len(p); {
		pos := g.off + int64(i)
		x := g.seed*0x9E3779B97F4A7C15 ^ uint64(pos/8)*0xBF58476D1CE4E5B9
		x ^= x >> 31
		x *= 0x94D049BB133111EB
		x ^= x >> 29
		binary.LittleEndian.PutUint64(w[:], x)
		i += copy(p[i:], w[pos%8:])
	}
	g.off += int64(len(p))
	g.n -= int64(len(p))
	return len(p), nil
}

// putStream PUTs size generated bytes without holding them.
func putStream(r *rig, vol, path string, size int64, seed uint64, rate int64) (int, string) {
	q := url.Values{"path": {path}, "mkdirs": {"1"}}
	req, _ := http.NewRequest("PUT", r.srv.URL+"/v1/volumes/"+vol+"/file?"+q.Encode(), &genReader{seed: seed, n: size, rate: rate})
	req.ContentLength = size
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err.Error()
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}
