package client2

// Access recording and replay prefetch.
//
// With Config.Record = NAME, the mount records the ordered set of (file,
// chunk) its READs first touch (chunks of the shared base version only: data
// this mount wrote itself is not recorded). SaveRecording writes it to the
// volume as /.sfs-rec/NAME (gzip, a "sfsrec 1" header, then one line per
// chunk: index, tab, quoted path), so every later mount of the volume can
// read it. With Config.Replay = NAME, a mount reads that file at start and
// prefetches the chunks it names in recorded order, as speculative fetches
// (readahead.go): replayWorkers files at a time, each GET holding one of the
// client's speculative slots, so demand READs never queue behind it.

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

const (
	recDir        = ".sfs-rec"
	recMagic      = "sfsrec 1"
	replayWorkers = 16
)

type recKey struct {
	ino uint64
	idx int
}

type recorder struct {
	mu    sync.Mutex
	seen  map[recKey]struct{}
	order []recKey
	names map[uint64]nodeName // ino -> parent and name it was looked up by
}

func newRecorder() *recorder {
	return &recorder{seen: map[recKey]struct{}{}, names: map[uint64]nodeName{}}
}

func (r *recorder) name(ino, parent uint64, name string) {
	r.mu.Lock()
	r.names[ino] = nodeName{parent, name}
	r.mu.Unlock()
}

func (r *recorder) touch(ino uint64, idx int) {
	k := recKey{ino, idx}
	r.mu.Lock()
	if _, ok := r.seen[k]; !ok {
		r.seen[k] = struct{}{}
		r.order = append(r.order, k)
	}
	r.mu.Unlock()
}

// recordRead: READ covered chunks i0..i1 (fd.mu held).
func (fd *fileData) recordRead(i0, i1 int) {
	for i := i0; i <= i1; i++ {
		if fd.dirty[i] || (!fd.baseInline && i >= fd.nbase) {
			continue
		}
		fd.c.rec.touch(fd.ino, i)
	}
}

// pathLocked: the path of ino from the root ("" if not known). r.mu held.
func (r *recorder) pathLocked(ino uint64) string {
	var comps []string
	for d := 0; ino != wire2.RootIno; d++ {
		nn, ok := r.names[ino]
		if !ok || d > 256 {
			return ""
		}
		comps = append(comps, nn.name)
		ino = nn.parent
	}
	for i, j := 0, len(comps)-1; i < j; i, j = i+1, j-1 {
		comps[i], comps[j] = comps[j], comps[i]
	}
	return strings.Join(comps, "/")
}

type recItem struct {
	path string
	idx  int
}

func encodeRecording(items []recItem) []byte {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	w := bufio.NewWriter(zw)
	fmt.Fprintln(w, recMagic)
	for _, it := range items {
		fmt.Fprintf(w, "%d\t%s\n", it.idx, strconv.Quote(it.path))
	}
	w.Flush()
	zw.Close()
	return buf.Bytes()
}

func decodeRecording(b []byte) ([]recItem, error) {
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	const maxRecordingBytes = 32 << 20
	raw, err := io.ReadAll(io.LimitReader(zr, maxRecordingBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > maxRecordingBytes {
		return nil, fmt.Errorf("recording exceeds %d bytes", maxRecordingBytes)
	}
	lines := strings.Split(string(raw), "\n")
	if len(lines) == 0 || lines[0] != recMagic {
		return nil, fmt.Errorf("recording: not %q", recMagic)
	}
	var out []recItem
	for _, l := range lines[1:] {
		if l == "" {
			continue
		}
		tab := strings.IndexByte(l, '\t')
		if tab < 0 {
			return nil, fmt.Errorf("recording: bad line %q", l)
		}
		idx, err := strconv.Atoi(l[:tab])
		if err != nil || idx < 0 {
			return nil, fmt.Errorf("recording: bad index in %q", l)
		}
		p, err := strconv.Unquote(l[tab+1:])
		if err != nil {
			return nil, fmt.Errorf("recording: bad path in %q", l)
		}
		out = append(out, recItem{p, idx})
	}
	return out, nil
}

// recorded: the recording so far, as paths (entries whose path is unknown
// are left out).
func (c *Client) recorded() []recItem {
	r := c.rec
	if r == nil {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]recItem, 0, len(r.order))
	for _, k := range r.order {
		if p := r.pathLocked(k.ino); p != "" && !strings.HasPrefix(p, recDir+"/") {
			out = append(out, recItem{p, k.idx})
		}
	}
	return out
}

// SaveRecording writes the recording to /.sfs-rec/<Config.Record>.
func (c *Client) SaveRecording() (int, syscall.Errno) {
	if c.rec == nil || c.cfg.Record == "" {
		return 0, syscall.EINVAL
	}
	items := c.recorded()
	dir, errno := c.MkdirP(wire2.RootIno, recDir)
	if errno != 0 {
		return 0, errno
	}
	f, _, errno := c.Create(dir, c.cfg.Record, 0o644, false, true)
	if errno != 0 {
		return 0, errno
	}
	if errno := f.WriteAt(encodeRecording(items), 0); errno != 0 {
		f.Close()
		return 0, errno
	}
	return len(items), f.Close()
}

func (c *Client) loadRecording(name string) ([]recItem, syscall.Errno) {
	dir, errno := c.lookup(wire2.RootIno, recDir)
	if errno != 0 {
		return nil, errno
	}
	f, errno := c.OpenName(dir.Ino, name, false)
	if errno != 0 {
		return nil, errno
	}
	b, _, errno := f.ReadAll()
	f.Close()
	if errno != 0 {
		return nil, errno
	}
	items, err := decodeRecording(b)
	if err != nil {
		c.logf("replay %s: %v", name, err)
		return nil, syscall.EINVAL
	}
	return items, 0
}

type replayStats struct {
	started  atomic.Int64 // unix ns
	finished atomic.Int64
	files    atomic.Int64
	chunks   atomic.Int64 // fetches issued (absent at replay time)
	missing  atomic.Int64 // paths that no longer resolve
}

// replay prefetches the chunks of recording name (runs in the background).
func (c *Client) replay(name string) {
	rs := &c.replayStats
	rs.started.Store(time.Now().UnixNano())
	defer func() { rs.finished.Store(time.Now().UnixNano()) }()
	items, errno := c.loadRecording(name)
	if errno != 0 {
		c.logf("replay %s: load: errno %d", name, errno)
		return
	}
	// one job per file, in first-touch order of the file
	type job struct {
		path string
		idx  []int
	}
	var jobs []*job
	byPath := map[string]*job{}
	for _, it := range items {
		j := byPath[it.path]
		if j == nil {
			j = &job{path: it.path}
			byPath[it.path] = j
			jobs = append(jobs, j)
		}
		j.idx = append(j.idx, it.idx)
	}
	var dmu sync.Mutex
	dirs := map[string]uint64{"": wire2.RootIno}
	ch := make(chan *job)
	var wg sync.WaitGroup
	for w := 0; w < replayWorkers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range ch {
				parent, base := "", j.path
				if k := strings.LastIndexByte(j.path, '/'); k >= 0 {
					parent, base = j.path[:k], j.path[k+1:]
				}
				pino, ok := resolveDirRec(c, &dmu, dirs, parent)
				if !ok {
					rs.missing.Add(1)
					continue
				}
				in, errno := c.lookup(pino, base)
				if errno != 0 || in.Type != "f" {
					rs.missing.Add(1)
					continue
				}
				rs.files.Add(1)
				c.prefetchFile(in, j.idx)
			}
		}()
	}
	for _, j := range jobs {
		ch <- j
	}
	close(ch)
	wg.Wait()
	c.logf("replay %s: %d chunks of %d files (%d issued, %d paths gone) in %v", name, len(items), len(jobs),
		rs.chunks.Load(), rs.missing.Load(), time.Since(time.Unix(0, rs.started.Load())).Round(time.Millisecond))
}

func resolveDirRec(c *Client, dmu *sync.Mutex, dirs map[string]uint64, p string) (uint64, bool) {
	dmu.Lock()
	ino, ok := dirs[p]
	dmu.Unlock()
	if ok {
		return ino, true
	}
	parent, base := "", p
	if k := strings.LastIndexByte(p, '/'); k >= 0 {
		parent, base = p[:k], p[k+1:]
	}
	pino, ok := resolveDirRec(c, dmu, dirs, parent)
	if !ok {
		return 0, false
	}
	in, errno := c.lookup(pino, base)
	if errno != 0 || in.Type != "d" {
		return 0, false
	}
	dmu.Lock()
	dirs[p] = in.Ino
	dmu.Unlock()
	return in.Ino, true
}

// prefetchFile fetches chunks idx of file in (absent ones) as replay
// speculation and waits for them (the worker's concurrency is the bound).
func (c *Client) prefetchFile(in *wire2.Inode, idx []int) {
	fd, _ := c.file(in.Ino)
	fd, errno := c.liveFD(in.Ino, fd, func(fd *fileData) syscall.Errno { fd.observe(in); return 0 })
	if errno != 0 {
		return
	}
	var wait []*chunkFetch
	if fd.ensureCurrent() == nil && !fd.baseInline && fd.ensureShas() == nil {
		for _, i := range idx {
			if i < len(fd.shas) && fd.absent(i) {
				wait = append(wait, fd.startFetch(i, kindReplay))
				c.replayStats.chunks.Add(1)
			}
		}
	}
	fd.mu.Unlock()
	for _, f := range wait {
		<-f.done
	}
}

func (c *Client) replayStatsMap() map[string]any {
	rs := &c.replayStats
	m := map[string]any{"replay_files": rs.files.Load(), "replay_chunks_issued": rs.chunks.Load(), "replay_missing": rs.missing.Load()}
	if s, f := rs.started.Load(), rs.finished.Load(); s > 0 && f > 0 {
		m["replay_ms"] = (f - s) / 1e6
	}
	if c.rec != nil {
		c.rec.mu.Lock()
		m["record_items"] = len(c.rec.order)
		c.rec.mu.Unlock()
	}
	return m
}
