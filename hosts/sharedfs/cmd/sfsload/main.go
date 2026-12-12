// sfsload drives a metad through the real client (client2, the code the FUSE
// mount runs, without a kernel) to grow volumes to production size and to
// measure the metadata ops while they grow.
//
//	sfsload tree    -vol big -files 5000000 -workers 8   one volume, depth-6 tree
//	sfsload many    -vols 2000 -files 20000 -conc 16     many volumes of one size
//	sfsload probe   -vol big -n 200                      p50/p99 of the metadata ops
//	sfsload mount   -vol big -n 5                        cold attach of a mount
//	sfsload writers -vols 500 -sessions 200 -rate 55     commits from many sessions
//	sfsload hostwriters -hosts 17 -writers 1700 -wrate 1 writers multiplexed per session
//	sfsload verify  -acks a1,a2 -size 1024               read back every acked file
//
// Every tree is a pure function of (-seed, -files, -fan, -leafmin, -leafmax),
// so probe and writers find the names tree and many created without listing.
// tree and many record the leaf dirs they finished in -state and skip them
// when re-run.
package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	_ "net/http/pprof"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type common struct {
	metad, http, cache, state, id string
	cacheMB                       int64
	seed                          int64
	files                         int
	fan                           string
	leafMin, leafMax              int
	big                           int
	payload                       string
	maxRSS                        int
	pprof                         string
	reqTimeout                    time.Duration
}

// rssGuard exits the process when its anonymous resident memory passes
// maxMB (a long-lived mount keeps what it wrote; the progress records let a
// re-run resume). The lease journals are mapped files and are not counted.
func rssGuard(maxMB int) {
	if maxMB <= 0 {
		return
	}
	go func() {
		for range time.Tick(time.Second) {
			b, err := os.ReadFile("/proc/self/status")
			if err != nil {
				return
			}
			for _, ln := range strings.Split(string(b), "\n") {
				if f := strings.Fields(ln); len(f) >= 2 && f[0] == "RssAnon:" {
					kb, _ := strconv.ParseInt(f[1], 10, 64)
					if kb>>10 > int64(maxMB) {
						emit(map[string]any{"exit": "rss", "rss_anon_mb": kb >> 10})
						os.Exit(3)
					}
				}
			}
		}
	}()
}

func (c *common) start() {
	rssGuard(c.maxRSS)
	if c.pprof != "" {
		go http.ListenAndServe(c.pprof, nil)
	}
}

func (c *common) flags(fs *flag.FlagSet) {
	fs.IntVar(&c.maxRSS, "max-rss", 3000, "exit when resident memory passes this (MiB; 0 = no limit)")
	fs.StringVar(&c.pprof, "pprof", "", "serve net/http/pprof on this addr")
	fs.DurationVar(&c.reqTimeout, "req-timeout", 60*time.Second, "client request deadline (a mount's default is 15s)")
	fs.StringVar(&c.metad, "metad", "127.0.0.1:7600", "metad ops addr (comma list)")
	fs.StringVar(&c.http, "http", "127.0.0.1:7601", "metad chunk HTTP addr")
	fs.StringVar(&c.cache, "cache", "/tmp/sfsload-cache", "client cache root (one subdir per client)")
	fs.StringVar(&c.state, "state", "/tmp/sfsload-state", "progress records")
	fs.StringVar(&c.id, "id", "", "client id prefix (default hostname/pid)")
	fs.Int64Var(&c.cacheMB, "cache-mb", 64, "client metadata cache budget per client (MiB)")
	fs.Int64Var(&c.seed, "seed", 1, "tree seed")
	fs.IntVar(&c.files, "files", 20000, "files per volume")
	fs.StringVar(&c.fan, "fan", "4,6,8,6", "dirs per interior dir, per level (the leaf dirs are one level below)")
	fs.IntVar(&c.leafMin, "leafmin", 50, "files per leaf dir, min (log-uniform)")
	fs.IntVar(&c.leafMax, "leafmax", 5000, "files per leaf dir, max")
	fs.IntVar(&c.big, "big", 0, "leaf dir 0 has exactly this many files (0 = drawn like the others)")
	fs.StringVar(&c.payload, "payload", "mix", "file bytes: inline (<= 64 B, in the inode) | mix (30% inline, 70% 1-4 KiB from a 512-payload pool)")
}

func (c *common) idPrefix() string {
	if c.id != "" {
		return c.id
	}
	h, _ := os.Hostname()
	return fmt.Sprintf("%s/%d", h, os.Getpid())
}

func (c *common) client(vol, tag string, noLeases bool) (*client2.Client, error) {
	id := c.idPrefix() + "/" + vol + "/" + tag
	dir := filepath.Join(c.cache, strings.ReplaceAll(vol+"-"+tag, "/", "_"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	cfg := client2.Config{Metad: c.metad, HTTP: c.http, Vol: vol, Cache: dir, ID: id, Mountpoint: "/" + id,
		CacheBytes: c.cacheMB << 20, NoLeases: noLeases, ReqTimeout: c.reqTimeout}
	cl, err := client2.New(cfg)
	if err != nil {
		return nil, err
	}
	if err := cl.Start(); err != nil {
		cl.Close()
		return nil, err
	}
	return cl, nil
}

// ---------------- the tree ----------------

type leaf struct {
	idx   int
	path  []string // dir names from the root, the leaf dir last
	files int
}

var words = []string{"index", "util", "main", "config", "test", "types", "api", "model", "view", "core",
	"handler", "client", "server", "schema", "data", "parse", "build", "cache", "store", "event"}
var exts = []string{"ts", "js", "go", "py", "json", "md", "tsx", "css", "map", "txt"}

func fileName(leaf, i int) string {
	return fmt.Sprintf("%s_%s_%05d.%s", words[(leaf+i)%len(words)], words[(i*7)%len(words)], i, exts[(leaf*3+i)%len(exts)])
}

func (c *common) plan() []leaf {
	var fan []int
	for _, s := range strings.Split(c.fan, ",") {
		if s == "" {
			continue
		}
		n, _ := strconv.Atoi(s)
		fan = append(fan, max(n, 1))
	}
	interior := 1
	for _, f := range fan {
		interior *= f
	}
	rng := rand.New(rand.NewSource(c.seed))
	lmin, lmax := math.Log(float64(c.leafMin)), math.Log(float64(c.leafMax))
	var out []leaf
	total := 0
	for i := 0; total < c.files; i++ {
		n := int(math.Exp(lmin + rng.Float64()*(lmax-lmin)))
		if i == 0 && c.big > 0 {
			n = c.big
		}
		n = min(n, c.files-total)
		// interior position: the leaf's slot spread over every interior dir
		at := i % interior
		path := make([]string, 0, len(fan)+1)
		div := interior
		for lv, f := range fan {
			div /= f
			path = append(path, fmt.Sprintf("%s%d", string(rune('a'+lv)), (at/div)%f))
		}
		name := fmt.Sprintf("leaf%d", i)
		if i == 0 && c.big > 0 {
			name = "big"
		}
		path = append(path, name)
		out = append(out, leaf{idx: i, path: path, files: n})
		total += n
	}
	return out
}

var pool [][]byte

func initPool() {
	pool = make([][]byte, 512)
	for i := range pool {
		n := 1024 + (i*37)%3072
		b := make([]byte, n)
		h := sha256.Sum256([]byte(strconv.Itoa(i)))
		for j := range b {
			b[j] = h[j%32] ^ byte(j)
		}
		pool[i] = b
	}
}

func (c *common) data(leaf, i int) []byte {
	if c.payload == "inline" || (leaf*131+i)%10 < 3 {
		return []byte(fmt.Sprintf("// %d/%d %s\n", leaf, i, strings.Repeat("x", (i%5)*8)))
	}
	return pool[(leaf*31+i)%len(pool)]
}

func mkdirP(cl *client2.Client, path []string) (uint64, syscall.Errno) {
	cur := uint64(wire2.RootIno)
	for _, n := range path {
		in, errno := cl.LibLookup(cur, n)
		if errno == 0 {
			cur = in.Ino
			continue
		}
		if errno != syscall.ENOENT {
			return 0, errno
		}
		ino, errno := cl.LibMkdir(cur, n)
		if errno == syscall.EEXIST {
			in, errno = cl.LibServerLookup(cur, n)
			if errno == 0 {
				ino = in.Ino
			}
		}
		if errno != 0 {
			return 0, errno
		}
		cur = ino
	}
	return cur, 0
}

func lookupP(cl *client2.Client, path []string, server bool) (uint64, syscall.Errno) {
	cur := uint64(wire2.RootIno)
	for _, n := range path {
		var in *wire2.Inode
		var errno syscall.Errno
		if server {
			in, errno = cl.LibServerLookup(cur, n)
		} else {
			in, errno = cl.LibLookup(cur, n)
		}
		if errno != 0 {
			return 0, errno
		}
		cur = in.Ino
	}
	return cur, 0
}

// ---------------- progress records ----------------

type doneSet struct {
	mu sync.Mutex
	f  *os.File
	m  map[string]bool
}

func openDone(path string) (*doneSet, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	d := &doneSet{m: map[string]bool{}}
	if f, err := os.Open(path); err == nil {
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			d.m[sc.Text()] = true
		}
		f.Close()
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, err
	}
	d.f = f
	return d, nil
}

func (d *doneSet) has(k string) bool { d.mu.Lock(); defer d.mu.Unlock(); return d.m[k] }
func (d *doneSet) add(k string) {
	d.mu.Lock()
	d.m[k] = true
	fmt.Fprintln(d.f, k)
	d.mu.Unlock()
}

// ---------------- latency recording ----------------

type lat struct {
	mu sync.Mutex
	m  map[string][]time.Duration
	e  map[string]int
}

func newLat() *lat { return &lat{m: map[string][]time.Duration{}, e: map[string]int{}} }

func (l *lat) add(op string, d time.Duration, errno syscall.Errno) {
	l.mu.Lock()
	if errno != 0 {
		l.e[op+":"+errno.Error()]++
	} else {
		l.m[op] = append(l.m[op], d)
	}
	l.mu.Unlock()
}

func pct(ds []time.Duration, p float64) float64 {
	if len(ds) == 0 {
		return 0
	}
	i := int(math.Ceil(p*float64(len(ds)))) - 1
	return float64(ds[max(0, min(i, len(ds)-1))].Microseconds()) / 1000
}

func (l *lat) report(tag string) map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := map[string]any{"tag": tag, "at": time.Now().UTC().Format(time.RFC3339)}
	ops := map[string]any{}
	for op, ds := range l.m {
		sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
		ops[op] = map[string]any{"n": len(ds), "p50_ms": pct(ds, .5), "p90_ms": pct(ds, .9), "p99_ms": pct(ds, .99), "p999_ms": pct(ds, .999), "max_ms": pct(ds, 1)}
	}
	out["ops"] = ops
	if len(l.e) > 0 {
		out["errors"] = l.e
	}
	return out
}

func emit(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func timed(l *lat, op string, f func() syscall.Errno) syscall.Errno {
	t := time.Now()
	e := f()
	l.add(op, time.Since(t), e)
	return e
}

// ---------------- populate ----------------

// fillLeaf creates the leaf dir's missing files, then fsyncs the dir.
func (c *common) fillLeaf(cl *client2.Client, lf leaf, created *atomic.Int64) error {
	dir, errno := mkdirP(cl, lf.path)
	if errno != 0 {
		return fmt.Errorf("mkdir %v: %v", lf.path, errno)
	}
	for i := 0; i < lf.files; i++ {
		_, errno := cl.LibCreateFile(dir, fileName(lf.idx, i), c.data(lf.idx, i))
		if errno == syscall.EEXIST { // a previous run's file (it stopped before the leaf's record)
			continue
		}
		if errno != 0 {
			return fmt.Errorf("create %v/%d: %v", lf.path, i, errno)
		}
		created.Add(1)
	}
	if errno := cl.LibFsync(dir); errno != 0 {
		return fmt.Errorf("fsync %v: %v", lf.path, errno)
	}
	return nil
}

func progress(label string, created *atomic.Int64, total int64, stop chan struct{}) {
	t0 := time.Now()
	last, lastT := int64(0), t0
	tk := time.NewTicker(10 * time.Second)
	defer tk.Stop()
	for {
		select {
		case <-stop:
			return
		case now := <-tk.C:
			n := created.Load()
			emit(map[string]any{"progress": label, "files": n, "of": total, "rate": float64(n-last) / now.Sub(lastT).Seconds(),
				"avg_rate": float64(n) / now.Sub(t0).Seconds(), "elapsed_s": int(now.Sub(t0).Seconds())})
			last, lastT = n, now
		}
	}
}

func runTree(args []string) error {
	var c common
	fs := flag.NewFlagSet("tree", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "big", "volume")
	workers := fs.Int("workers", 8, "clients (mounts) writing in parallel, each its own leaf dirs")
	maxLeaves := fs.Int("max-leaves", 0, "fill at most this many leaf dirs, then exit (0 = all)")
	fs.Parse(args)
	c.start()
	initPool()
	leaves := c.plan()
	done, err := openDone(filepath.Join(c.state, *vol+".leaves"))
	if err != nil {
		return err
	}
	var todo []leaf
	for _, lf := range leaves {
		if !done.has(strconv.Itoa(lf.idx)) && (*maxLeaves == 0 || len(todo) < *maxLeaves) {
			todo = append(todo, lf)
		}
	}
	emit(map[string]any{"tree": *vol, "leaves": len(leaves), "todo": len(todo), "files": c.files})
	var created atomic.Int64
	stop := make(chan struct{})
	go progress(*vol, &created, int64(c.files), stop)
	q := make(chan leaf)
	go func() {
		for _, lf := range todo {
			q <- lf
		}
		close(q)
	}()
	var wg sync.WaitGroup
	var failed atomic.Int64
	for w := 0; w < *workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			// a mount keeps every entry of a dir it holds a lease on: the
			// leases are released after each leaf and the client replaced
			// every 25 leaves, so a worker's memory stays bounded
			var cl *client2.Client
			n := 0
			defer func() {
				if cl != nil {
					cl.ReleaseAll()
					cl.Close()
				}
			}()
			for lf := range q {
				if cl == nil || n%25 == 0 {
					if cl != nil {
						cl.ReleaseAll()
						cl.Close()
						os.RemoveAll(filepath.Join(c.cache, fmt.Sprintf("%s-w%d-%d", *vol, w, n/25-1)))
					}
					var err error
					if cl, err = c.client(*vol, fmt.Sprintf("w%d-%d", w, n/25), false); err != nil {
						emit(map[string]any{"error": err.Error()})
						failed.Add(1)
						return
					}
				}
				n++
				// a failed leaf (an op timed out) is filled again: the files
				// it already has answer EEXIST and are skipped
				var err error
				for try := 0; try < 5; try++ {
					if err = c.fillLeaf(cl, lf, &created); err == nil {
						break
					}
					emit(map[string]any{"error": err.Error(), "try": try})
					time.Sleep(time.Duration(try+1) * 5 * time.Second)
				}
				if err != nil {
					failed.Add(1)
					continue
				}
				done.add(strconv.Itoa(lf.idx))
				cl.ReleaseAll()
			}
		}(w)
	}
	wg.Wait()
	close(stop)
	emit(map[string]any{"tree_done": *vol, "created": created.Load(), "failed_leaves": failed.Load()})
	return nil
}

func volName(prefix string, i int) string { return fmt.Sprintf("%s%05d", prefix, i) }

func runMany(args []string) error {
	var c common
	fs := flag.NewFlagSet("many", flag.ExitOnError)
	c.flags(fs)
	prefix := fs.String("prefix", "v", "volume name prefix")
	from := fs.Int("from", 0, "first volume index")
	n := fs.Int("vols", 2000, "volumes")
	conc := fs.Int("conc", 16, "volumes filled at once (one client each)")
	fs.Parse(args)
	c.start()
	initPool()
	done, err := openDone(filepath.Join(c.state, *prefix+".vols"))
	if err != nil {
		return err
	}
	var created atomic.Int64
	stop := make(chan struct{})
	go progress(*prefix, &created, int64(*n*c.files), stop)
	q := make(chan int)
	go func() {
		for i := *from; i < *from+*n; i++ {
			if !done.has(volName(*prefix, i)) {
				q <- i
			}
		}
		close(q)
	}()
	var wg sync.WaitGroup
	var nerr atomic.Int64
	for w := 0; w < *conc; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range q {
				vol := volName(*prefix, i)
				vc := c
				vc.seed = c.seed + int64(i)
				cl, err := vc.client(vol, "fill", false)
				if err != nil {
					emit(map[string]any{"error": vol + ": " + err.Error()})
					nerr.Add(1)
					continue
				}
				ok := true
				for _, lf := range vc.plan() {
					var err error
					for try := 0; try < 5; try++ {
						if err = vc.fillLeaf(cl, lf, &created); err == nil {
							break
						}
						emit(map[string]any{"error": vol + ": " + err.Error(), "try": try})
						time.Sleep(time.Duration(try+1) * 5 * time.Second)
					}
					if err != nil {
						ok = false
						break
					}
					cl.ReleaseAll()
				}
				cl.ReleaseAll()
				cl.Close()
				os.RemoveAll(filepath.Join(c.cache, vol+"-fill"))
				if ok {
					done.add(vol)
				} else {
					nerr.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	close(stop)
	emit(map[string]any{"many_done": *prefix, "created": created.Load(), "failed_vols": nerr.Load()})
	return nil
}

// ---------------- probe ----------------

// probe measures single metadata ops as a mount outside any lease sees them
// (NoLeases: every op is one request and one metad transaction).
func runProbe(args []string) error {
	var c common
	fs := flag.NewFlagSet("probe", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "big", "volume")
	n := fs.Int("n", 200, "samples per op")
	rd := fs.Int("readdirs", 10, "readdir samples of the big dir (fresh mount each)")
	conc := fs.Int("conc", 1, "probers in parallel (each n samples)")
	tag := fs.String("tag", "", "label of the report line")
	fs.Parse(args)
	c.start()
	leaves := c.plan()
	l := newLat()
	var wg sync.WaitGroup
	for p := 0; p < *conc; p++ {
		wg.Add(1)
		go func(p int) {
			defer wg.Done()
			if err := c.probeOne(*vol, leaves, *n, p, l); err != nil {
				emit(map[string]any{"error": err.Error()})
			}
		}(p)
	}
	wg.Wait()
	// readdir of the big dir from a cold mount: every page from metad
	if c.big > 0 {
		for i := 0; i < *rd; i++ {
			t0 := time.Now()
			cl, err := c.client(*vol, fmt.Sprintf("rd%d-%d", os.Getpid(), i), true)
			if err != nil {
				return err
			}
			l.add("attach", time.Since(t0), 0)
			dir, errno := lookupP(cl, leaves[0].path, true)
			if errno == 0 {
				var ents []wire2.Dirent
				errno = timed(l, "readdir_5k", func() syscall.Errno {
					var e syscall.Errno
					ents, e = cl.LibReaddir(dir)
					return e
				})
				if errno == 0 && len(ents) != c.big {
					l.add("readdir_5k_short", 0, syscall.EIO)
				}
			} else {
				l.add("readdir_5k", 0, errno)
			}
			cl.Close()
			os.RemoveAll(filepath.Join(c.cache, fmt.Sprintf("%s-rd%d-%d", *vol, os.Getpid(), i)))
		}
	}
	r := l.report(*tag)
	r["vol"] = *vol
	emit(r)
	return nil
}

func (c *common) probeOne(vol string, leaves []leaf, n, p int, l *lat) error {
	tag := fmt.Sprintf("probe%d-%d", os.Getpid(), p)
	cl, err := c.client(vol, tag, true)
	if err != nil {
		return err
	}
	defer func() { cl.Close(); os.RemoveAll(filepath.Join(c.cache, vol+"-"+tag)) }()
	rng := rand.New(rand.NewSource(time.Now().UnixNano() + int64(p)))
	pdir, errno := mkdirP(cl, []string{"probe", tag})
	if errno != 0 {
		return fmt.Errorf("probe dir: %v", errno)
	}
	for i := 0; i < n; i++ {
		lf := leaves[rng.Intn(len(leaves))]
		// lookup: each path component from metad (depth 6)
		var dir uint64
		cur := uint64(wire2.RootIno)
		ok := true
		for _, name := range lf.path {
			var in *wire2.Inode
			if timed(l, "lookup", func() syscall.Errno {
				var e syscall.Errno
				in, e = cl.LibServerLookup(cur, name)
				return e
			}) != 0 {
				ok = false
				break
			}
			cur = in.Ino
		}
		if !ok {
			continue
		}
		dir = cur
		fi := rng.Intn(lf.files)
		var fin *wire2.Inode
		if timed(l, "lookup", func() syscall.Errno {
			var e syscall.Errno
			fin, e = cl.LibServerLookup(dir, fileName(lf.idx, fi))
			return e
		}) != 0 {
			continue
		}
		timed(l, "getattr", func() syscall.Errno { _, e := cl.LibGetattr(fin.Ino); return e })
		// create, publish (overwrite), rename, unlink in the probe dir
		name := fmt.Sprintf("p%d", i)
		var ino uint64
		if timed(l, "create", func() syscall.Errno {
			var e syscall.Errno
			ino, e = cl.LibCreate(pdir, name, 0o644)
			return e
		}) != 0 {
			continue
		}
		timed(l, "publish", func() syscall.Errno { return cl.LibWriteFile(ino, []byte("probe "+name), true) })
		timed(l, "rename", func() syscall.Errno { return cl.LibRename(pdir, name, pdir, name+".r") })
		timed(l, "unlink", func() syscall.Errno { return cl.LibUnlink(pdir, name+".r") })
	}
	return nil
}

// ---------------- mount ----------------

func runMount(args []string) error {
	var c common
	fs := flag.NewFlagSet("mount", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "big", "volume")
	n := fs.Int("n", 5, "attaches")
	fs.Parse(args)
	c.start()
	leaves := c.plan()
	l := newLat()
	for i := 0; i < *n; i++ {
		tag := fmt.Sprintf("mnt%d-%d", os.Getpid(), i)
		t0 := time.Now()
		cl, err := c.client(*vol, tag, false)
		if err != nil {
			return err
		}
		l.add("start", time.Since(t0), 0)
		timed(l, "readdir_root", func() syscall.Errno { _, e := cl.LibReaddir(wire2.RootIno); return e })
		lf := leaves[len(leaves)/2]
		var dir uint64
		timed(l, "resolve_depth6", func() syscall.Errno {
			var e syscall.Errno
			dir, e = lookupP(cl, lf.path, false)
			return e
		})
		timed(l, "readdir_leaf", func() syscall.Errno { _, e := cl.LibReaddir(dir); return e })
		l.add("first_listing", time.Since(t0), 0)
		cl.Close()
		os.RemoveAll(filepath.Join(c.cache, *vol+"-"+tag))
	}
	r := l.report("mount")
	r["vol"] = *vol
	emit(r)
	return nil
}

// ---------------- writers ----------------

// writers: sessions commit at a fixed total rate. A commit = k files written
// in one dir of the volume (creates and overwrites), one of them saved
// atomically (write tmp, rename over), then fsync of the dir: it returns
// when every op of the commit is in metad.
func runWriters(args []string) error {
	var c common
	fs := flag.NewFlagSet("writers", flag.ExitOnError)
	c.flags(fs)
	prefix := fs.String("prefix", "v", "volume name prefix")
	from := fs.Int("from", 0, "first volume index")
	nv := fs.Int("vols", 500, "volumes")
	sessions := fs.Int("sessions", 200, "writer sessions")
	rate := fs.Float64("rate", 55, "commits per second, all sessions together")
	k := fs.Int("k", 20, "files per commit")
	dur := fs.Duration("dur", 2*time.Minute, "run time")
	every := fs.Duration("every", 30*time.Second, "report interval")
	wdir := fs.String("dir", "work", "top dir of the sessions' dirs (a new name: the mounts create it and take leases; an existing one: shared mode)")
	fs.Parse(args)
	c.start()
	initPool()
	type sess struct {
		cls  []*client2.Client
		dirs []uint64
	}
	ss := make([]*sess, *sessions)
	var wg sync.WaitGroup
	sem := make(chan struct{}, 32)
	for s := range ss {
		ss[s] = &sess{}
	}
	var setupErr atomic.Int64
	for v := 0; v < *nv; v++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(v int) {
			defer wg.Done()
			defer func() { <-sem }()
			vol := volName(*prefix, *from+v)
			cl, err := c.client(vol, fmt.Sprintf("wr%d", os.Getpid()), false)
			if err != nil {
				setupErr.Add(1)
				emit(map[string]any{"error": vol + ": " + err.Error()})
				return
			}
			dir, errno := mkdirP(cl, []string{*wdir, fmt.Sprintf("s%d", v%*sessions)})
			if errno != 0 {
				setupErr.Add(1)
				emit(map[string]any{"error": fmt.Sprintf("%s: workdir: %v", vol, errno)})
				return
			}
			s := ss[v%*sessions]
			mu.Lock()
			s.cls = append(s.cls, cl)
			s.dirs = append(s.dirs, dir)
			mu.Unlock()
		}(v)
	}
	wg.Wait()
	emit(map[string]any{"writers_ready": *nv - int(setupErr.Load()), "sessions": *sessions})
	l := newLat()
	var commits, files atomic.Int64
	stop := make(chan struct{})
	perSess := *rate / float64(*sessions)
	t0 := time.Now()
	for si, s := range ss {
		if len(s.cls) == 0 {
			continue
		}
		wg.Add(1)
		go func(si int, s *sess) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(int64(si)))
			next := time.Now().Add(time.Duration(rng.ExpFloat64() / perSess * float64(time.Second)))
			seq := 0
			for {
				if d := time.Until(next); d > 0 {
					select {
					case <-stop:
						return
					case <-time.After(d):
					}
				}
				select {
				case <-stop:
					return
				default:
				}
				next = next.Add(time.Duration(rng.ExpFloat64() / perSess * float64(time.Second)))
				vi := rng.Intn(len(s.cls))
				cl, dir := s.cls[vi], s.dirs[vi]
				seq++
				tc := time.Now()
				var fail syscall.Errno
				for j := 0; j < *k && fail == 0; j++ {
					// a working set of 4k names per dir: new files at first,
					// overwrites once it is full
					name := fileName(si, rng.Intn(4096))
					data := c.data(si, seq*(*k)+j)
					t := time.Now()
					in, e := cl.LibLookup(dir, name)
					switch {
					case e == syscall.ENOENT:
						_, e = cl.LibCreateFile(dir, name, data)
						l.add("w_create", time.Since(t), e)
						if e == syscall.EEXIST {
							e = 0
						}
					case e == 0:
						e = cl.LibWriteFile(in.Ino, data, true)
						l.add("w_overwrite", time.Since(t), e)
					}
					fail = e
					files.Add(1)
				}
				if fail == 0 {
					tmp := fmt.Sprintf(".tmp%d", seq)
					t := time.Now()
					if _, e := cl.LibCreateFile(dir, tmp, c.data(si, seq)); e == 0 {
						e = cl.LibRename(dir, tmp, dir, "state.json")
						l.add("w_atomic_save", time.Since(t), e)
					} else {
						l.add("w_atomic_save", time.Since(t), e)
					}
					fail = timed(l, "w_fsync", func() syscall.Errno { return cl.LibFsync(dir) })
				}
				l.add("commit", time.Since(tc), fail)
				commits.Add(1)
			}
		}(si, s)
	}
	end := time.After(*dur)
	tk := time.NewTicker(*every)
	lastC, lastT := int64(0), t0
loop:
	for {
		select {
		case <-end:
			break loop
		case now := <-tk.C:
			n := commits.Load()
			emit(map[string]any{"writers_progress": now.Sub(t0).Round(time.Second).String(), "commits": n,
				"rate": float64(n-lastC) / now.Sub(lastT).Seconds(), "files": files.Load()})
			lastC, lastT = n, now
		}
	}
	close(stop)
	wg.Wait()
	el := time.Since(t0).Seconds()
	r := l.report("writers")
	r["commits_per_s"] = float64(commits.Load()) / el
	r["files_per_s"] = float64(files.Load()) / el
	r["offered_per_s"] = *rate
	emit(r)
	for _, s := range ss {
		for _, cl := range s.cls {
			cl.ReleaseAll()
			cl.Close()
		}
	}
	return nil
}

var mu sync.Mutex

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: sfsload tree|many|probe|mount|writers|mounts|hostwriters|verify [flags]")
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "tree":
		err = runTree(os.Args[2:])
	case "many":
		err = runMany(os.Args[2:])
	case "probe":
		err = runProbe(os.Args[2:])
	case "mount":
		err = runMount(os.Args[2:])
	case "writers":
		err = runWriters(os.Args[2:])
	case "mounts":
		err = runMounts(os.Args[2:])
	case "hostwriters":
		err = runHostWriters(os.Args[2:])
	case "verify":
		err = runVerify(os.Args[2:])
	default:
		err = fmt.Errorf("unknown mode %q", os.Args[1])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "sfsload:", err)
		os.Exit(1)
	}
}
