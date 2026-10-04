// volscan checks volume commits for file bytes that differ from the version
// their index names. It only reads: index pages, image maps and blocks come
// from S3 through the same store the gateway uses, and nothing is written
// back.
//
// Every file row carries the vid of the commit that wrote it. When that
// commit is still retained (a mount's side commit, typically) and holds the
// same path at the same vid, the file's bytes in the scanned commit must equal
// its bytes there. A file with no such source is checked for ext4 metadata in
// its data instead: an extent tree block (header magic 0xf30a, eh_max 340) or
// an xattr block (magic 0xea020000), the bytes a late helper write leaves in a
// block it reused.
//
// Input is one JSON object per line, one per commit (see -h for the query).
// Volumes are scanned one at a time; the state file records each finished
// (volume, commit) so a rerun resumes where it stopped. Findings go to -out as
// JSON lines.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

const usageQuery = `\copy (select row_to_json(t) from (
  select c.id, c.volume_id, c.org_id, c.kind, c.sub_path, c.image_sha, c.index_sha,
         c.size_bytes, c.s3_written, c.purged_at is not null as purged,
         v.head_commit_id = c.id as is_head
  from volume_commits c join volumes v on v.id = c.volume_id
  where v.driver = 'vold' and v.deleted_at is null) t) to 'commits.jsonl'`

type commit struct {
	ID        string `json:"id"`
	VolumeID  string `json:"volume_id"`
	OrgID     string `json:"org_id"`
	Kind      string `json:"kind"`
	SubPath   string `json:"sub_path"`
	ImageSha  string `json:"image_sha"`
	IndexSha  string `json:"index_sha"`
	SizeBytes int64  `json:"size_bytes"`
	S3Written bool   `json:"s3_written"`
	Purged    bool   `json:"purged"`
	IsHead    bool   `json:"is_head"`
}

func (c *commit) ref() volimg.CommitRef {
	// A side commit of a sub_path mount is stored re-rooted in its own
	// commit directory; SubPath on a ref names a derived cache image.
	return volimg.CommitRef{CommitID: c.ID, ImageSha: c.ImageSha, IndexSha: c.IndexSha, SizeBytes: c.SizeBytes}
}

// finding is one report line.
type finding struct {
	Volume       string `json:"volume"`
	Org          string `json:"org"`
	Commit       string `json:"commit"`
	Path         string `json:"path,omitempty"`
	Size         uint64 `json:"size,omitempty"`
	Vid          string `json:"vid,omitempty"`
	Kind         string `json:"kind"` // mismatch | metadata_in_data | error
	Source       string `json:"source,omitempty"`
	Offset       int64  `json:"offset,omitempty"`
	ExpectedSHA  string `json:"expected_sha256,omitempty"`
	ActualSHA    string `json:"actual_sha256,omitempty"`
	ActualPrefix string `json:"actual_block_prefix,omitempty"`
	Detail       string `json:"detail,omitempty"`
}

// limiter is a byte-rate token bucket over every image read.
type limiter struct {
	mu   sync.Mutex
	rate float64
	tok  float64
	last time.Time
}

func (l *limiter) wait(n int) {
	if l.rate <= 0 {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	l.tok = min(l.rate, l.tok+now.Sub(l.last).Seconds()*l.rate)
	l.last = now
	l.tok -= float64(n)
	if l.tok < 0 {
		time.Sleep(time.Duration(-l.tok / l.rate * float64(time.Second)))
	}
}

type limitedImg struct {
	img *volimg.Layered
	lim *limiter
	n   *atomic.Int64
}

func (r limitedImg) ReadAt(p []byte, off int64) (int, error) {
	r.lim.wait(len(p))
	r.n.Add(int64(len(p)))
	return r.img.ReadAt(p, off)
}

type loaded struct {
	c   *commit
	idx *volimg.Index
	m   *volimg.ImageMap
	img *volimg.Layered
}

type scanner struct {
	ctx     context.Context
	st      volimg.BlockStore
	lim     *limiter
	byVid   map[[16]byte]*commit
	sig     bool
	workers int
	read    atomic.Int64
	files   atomic.Int64
	checked atomic.Int64 // compared with the commit that wrote them
	sigOnly atomic.Int64 // no retained source: metadata signature only
	outMu   sync.Mutex
	out     *json.Encoder
	found   atomic.Int64
}

// retry runs f up to three times: S3 has transient failures.
func (s *scanner) retry(f func() error) error {
	var err error
	for i := 0; i < 3; i++ {
		if err = f(); err == nil || s.ctx.Err() != nil {
			return err
		}
		time.Sleep(time.Duration(i+1) * time.Second)
	}
	return err
}

func (s *scanner) load(c *commit) (l *loaded, err error) {
	err = s.retry(func() error {
		l, err = s.load1(c)
		return err
	})
	return l, err
}

func (s *scanner) load1(c *commit) (*loaded, error) {
	ctx := volimg.WithVolume(s.ctx, c.VolumeID)
	idx, err := volimg.LoadIndex(ctx, s.st, c.OrgID, c.VolumeID, c.ref())
	if err != nil {
		return nil, fmt.Errorf("index of %s: %w", c.ID, err)
	}
	m, err := volimg.LoadImage(ctx, s.st, c.OrgID, c.VolumeID, c.ref())
	if err != nil {
		return nil, fmt.Errorf("image of %s: %w", c.ID, err)
	}
	return &loaded{c: c, idx: idx, m: m, img: volimg.NewLayered(ctx, s.st, c.OrgID, m, 1)}, nil
}

func (s *scanner) file(l *loaded, e *volimg.Entry) *volimg.ImageFile {
	return &volimg.ImageFile{Img: limitedImg{l.img, s.lim, &s.read}, BlockSHA: l.m.BlockSHA, Entry: e}
}

func (s *scanner) report(f finding) {
	if f.Kind == "error" && s.ctx.Err() != nil {
		return // stopped: the commit is not recorded done and is rescanned
	}
	s.found.Add(1)
	s.outMu.Lock()
	_ = s.out.Encode(f)
	s.outMu.Unlock()
}

// metadataBlock names the ext4 metadata a 4 KiB data block looks like, or "".
func metadataBlock(b []byte) string {
	if len(b) < 32 {
		return ""
	}
	le16 := func(o int) uint16 { return binary.LittleEndian.Uint16(b[o:]) }
	if b[0] == 0x0a && b[1] == 0xf3 && le16(4) == (volimg.FSBlockSize-12)/12 && le16(2) <= le16(4) && le16(6) <= 5 {
		return "ext4 extent block"
	}
	if binary.LittleEndian.Uint32(b) == 0xea020000 && binary.LittleEndian.Uint32(b[8:]) == 1 {
		return "ext4 xattr block"
	}
	return ""
}

func hashFile(f *volimg.ImageFile) (string, error) {
	h := sha256.New()
	buf := make([]byte, volimg.BlockSize)
	for off := int64(0); off < f.Size(); off += int64(len(buf)) {
		n := min(int64(len(buf)), f.Size()-off)
		if _, err := f.ReadAt(buf[:n], off); err != nil {
			return "", err
		}
		h.Write(buf[:n])
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// firstDiff is the first 4 KiB block where a and b differ, -1 when none.
func firstDiff(a, b *volimg.ImageFile) (int64, []byte, error) {
	ba, bb := make([]byte, volimg.BlockSize), make([]byte, volimg.BlockSize)
	for off := int64(0); off < a.Size(); off += volimg.BlockSize {
		if sa, ok := a.Share(off); ok {
			if sb, ok := b.Share(off); ok && sa == sb {
				continue
			}
		}
		n := min(int64(volimg.BlockSize), a.Size()-off)
		if _, err := a.ReadAt(ba[:n], off); err != nil {
			return 0, nil, err
		}
		if _, err := b.ReadAt(bb[:n], off); err != nil {
			return 0, nil, err
		}
		for o := int64(0); o < n; o += volimg.FSBlockSize {
			hi := min(o+volimg.FSBlockSize, n)
			if !bytes.Equal(ba[o:hi], bb[o:hi]) {
				return off + o, append([]byte(nil), ba[o:hi]...), nil
			}
		}
	}
	return -1, nil, nil
}

// sigScan reads a file and reports the first block holding ext4 metadata.
func (s *scanner) sigScan(f *volimg.ImageFile) (int64, []byte, string, error) {
	buf := make([]byte, volimg.BlockSize)
	for off := int64(0); off < f.Size(); off += volimg.BlockSize {
		n := min(int64(volimg.BlockSize), f.Size()-off)
		if _, err := f.ReadAt(buf[:n], off); err != nil {
			return 0, nil, "", err
		}
		for o := int64(0); o+volimg.FSBlockSize <= n; o += volimg.FSBlockSize {
			if what := metadataBlock(buf[o : o+volimg.FSBlockSize]); what != "" {
				return off + o, append([]byte(nil), buf[o:o+volimg.FSBlockSize]...), what, nil
			}
		}
	}
	return -1, nil, "", nil
}

func prefix(b []byte) string { return hex.EncodeToString(b[:min(len(b), 16)]) }

// source is the retained commit that wrote vid, when there is one other
// than c itself.
func (s *scanner) source(c *commit, vid [16]byte) *commit {
	src := s.byVid[vid]
	if src == nil || src.ID == c.ID || src.VolumeID != c.VolumeID || src.Purged || !src.S3Written {
		return nil
	}
	return src
}

// srcPath is p in src's index: a sub_path side commit is re-rooted.
func srcPath(src *commit, p string) string {
	sub := strings.Trim(src.SubPath, "/")
	if sub == "" {
		return p
	}
	if p == sub || !volimg.IsUnder(p, sub) {
		return ""
	}
	return strings.TrimPrefix(p, sub+"/")
}

func (s *scanner) scanCommit(c *commit) error {
	head, err := s.load(c)
	if err != nil {
		return err
	}
	// Group the files by the commit that wrote them, so each source is
	// loaded once.
	groups := map[[16]byte][]*volimg.Entry{}
	err = head.idx.Walk(s.ctx, "", func(e *volimg.Entry) bool {
		if e.Type == volimg.TypeFile && e.Size > 0 {
			s.files.Add(1)
			cp := *e
			groups[e.Vid] = append(groups[e.Vid], &cp)
		}
		return s.ctx.Err() == nil
	})
	if err != nil {
		return err
	}
	vids := make([][16]byte, 0, len(groups))
	for v := range groups {
		vids = append(vids, v)
	}
	sort.Slice(vids, func(i, j int) bool { return bytes.Compare(vids[i][:], vids[j][:]) < 0 })
	ch := make(chan [16]byte)
	var wg sync.WaitGroup
	for w := 0; w < max(1, s.workers); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for v := range ch {
				s.scanGroup(c, head, v, groups[v])
			}
		}()
	}
	for _, v := range vids {
		if s.ctx.Err() != nil {
			break
		}
		ch <- v
	}
	close(ch)
	wg.Wait()
	return s.ctx.Err()
}

func (s *scanner) scanGroup(c *commit, head *loaded, vid [16]byte, es []*volimg.Entry) {
	var src *loaded
	var srcErr error
	if sc := s.source(c, vid); sc != nil {
		src, srcErr = s.load(sc)
	}
	for _, e := range es {
		if s.ctx.Err() != nil {
			return
		}
		base := finding{Volume: c.VolumeID, Org: c.OrgID, Commit: c.ID, Path: e.Path, Size: e.Size, Vid: volimg.VidString(e.Vid)}
		hf := s.file(head, e)
		if srcErr != nil {
			base.Kind, base.Detail = "error", srcErr.Error()
			s.report(base)
			srcErr = nil // once per group
		}
		if src != nil {
			if sp := srcPath(src.c, e.Path); sp != "" {
				se, ok, err := src.idx.Lookup(s.ctx, sp)
				if err == nil && ok && se.Type == volimg.TypeFile && se.Vid == e.Vid && se.Size == e.Size {
					s.checked.Add(1)
					sf := s.file(src, se)
					var off int64
					var blk []byte
					err := s.retry(func() (err error) {
						off, blk, err = firstDiff(hf, sf)
						return err
					})
					switch {
					case err != nil:
						base.Kind, base.Source, base.Detail = "error", src.c.ID, err.Error()
						s.report(base)
					case off >= 0:
						base.Kind, base.Source, base.Offset, base.ActualPrefix = "mismatch", src.c.ID, off, prefix(blk)
						base.Detail = metadataBlock(blk)
						base.ExpectedSHA, _ = hashFile(sf)
						base.ActualSHA, _ = hashFile(hf)
						s.report(base)
					}
					continue
				}
			}
		}
		if !s.sig {
			continue
		}
		s.sigOnly.Add(1)
		var off int64
		var blk []byte
		var what string
		err := s.retry(func() (err error) {
			off, blk, what, err = s.sigScan(hf)
			return err
		})
		switch {
		case err != nil:
			base.Kind, base.Detail = "error", err.Error()
			s.report(base)
		case off >= 0:
			base.Kind, base.Offset, base.ActualPrefix, base.Detail = "metadata_in_data", off, prefix(blk), what
			base.ActualSHA, _ = hashFile(hf)
			s.report(base)
		}
	}
}

func main() {
	in := flag.String("commits", "", "commit rows, one JSON object per line ('-' for stdin)")
	outPath := flag.String("out", "volscan-report.jsonl", "findings, appended as JSON lines")
	statePath := flag.String("state", "volscan-state.txt", "finished volume/commit pairs; a rerun skips them")
	scope := flag.String("scope", "head", "head: each volume's head; all: every retained non-side commit too")
	rate := flag.Float64("rate-mib", 64, "image read budget in MiB/s (0: unlimited)")
	par := flag.Int("s3-parallelism", 8, "S3 requests in flight")
	pause := flag.Duration("pause", 200*time.Millisecond, "sleep between commits")
	sig := flag.Bool("sig", true, "check files with no retained source for ext4 metadata in their data")
	only := flag.String("volume", "", "scan only this volume id")
	workers := flag.Int("workers", 8, "source commits checked at once within a commit")
	flag.Usage = func() {
		fmt.Fprintf(os.Stderr, "usage: volscan -commits commits.jsonl [flags]\n\nS3 comes from PT_S3_* (as on a host). Produce the input with psql:\n\n%s\n\n", usageQuery)
		flag.PrintDefaults()
	}
	flag.Parse()
	if *in == "" {
		flag.Usage()
		os.Exit(2)
	}
	cfg := s3.FromEnv()
	c3, err := s3.New(cfg)
	if err != nil {
		log.Fatal(err)
	}
	root := "vol"
	if p := c3.KeyPrefix(); p != "" {
		root = p + "/vol"
	}
	st := volimg.NewS3Store(volimg.S3Config{Client: c3.Mc(), Bucket: c3.Bucket(), Root: root, Parallelism: *par, BlockCache: 64 << 20})

	var r io.Reader = os.Stdin
	if *in != "-" {
		f, err := os.Open(*in)
		if err != nil {
			log.Fatal(err)
		}
		defer f.Close()
		r = f
	}
	var all []*commit
	byVid := map[[16]byte]*commit{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		if len(line) == 0 {
			continue
		}
		c := &commit{}
		if err := json.Unmarshal(line, c); err != nil {
			log.Fatalf("bad input line %q: %v", line, err)
		}
		all = append(all, c)
		byVid[volimg.VidOf(c.ID)] = c
	}
	if err := sc.Err(); err != nil {
		log.Fatal(err)
	}

	done := map[string]bool{}
	if b, err := os.ReadFile(*statePath); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			done[strings.TrimSpace(l)] = true
		}
	}
	stf, err := os.OpenFile(*statePath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		log.Fatal(err)
	}
	defer stf.Close()
	outf, err := os.OpenFile(*outPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		log.Fatal(err)
	}
	defer outf.Close()

	var todo []*commit
	for _, c := range all {
		if *only != "" && c.VolumeID != *only {
			continue
		}
		if c.Purged || !c.S3Written {
			continue
		}
		if c.IsHead || (*scope == "all" && c.Kind != "side") {
			todo = append(todo, c)
		}
	}
	// One volume at a time, head first, so a volume's sources stay cached.
	sort.SliceStable(todo, func(i, j int) bool {
		if todo[i].VolumeID != todo[j].VolumeID {
			return todo[i].VolumeID < todo[j].VolumeID
		}
		return todo[i].IsHead && !todo[j].IsHead
	})

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	s := &scanner{ctx: ctx, st: st, lim: &limiter{rate: *rate * (1 << 20), last: time.Now()}, byVid: byVid, sig: *sig,
		workers: *workers, out: json.NewEncoder(outf)}
	start := time.Now()
	for i, c := range todo {
		key := c.VolumeID + " " + c.ID
		if done[key] {
			continue
		}
		before := s.found.Load()
		if err := s.scanCommit(c); err != nil {
			if ctx.Err() != nil {
				break
			}
			s.report(finding{Volume: c.VolumeID, Org: c.OrgID, Commit: c.ID, Kind: "error", Detail: err.Error()})
		}
		if ctx.Err() != nil {
			break // not recorded: a rerun scans it again
		}
		fmt.Fprintln(stf, key)
		log.Printf("[%d/%d] %s %s head=%v findings=%d (files %d, compared %d, signature-only %d, read %d MiB, %s)", i+1, len(todo), c.VolumeID, c.ID,
			c.IsHead, s.found.Load()-before, s.files.Load(), s.checked.Load(), s.sigOnly.Load(), s.read.Load()>>20, time.Since(start).Round(time.Second))
		time.Sleep(*pause)
	}
	log.Printf("done: %d findings in %s (files %d, read %d MiB)", s.found.Load(), *outPath, s.files.Load(), s.read.Load()>>20)
	if s.found.Load() > 0 {
		os.Exit(1)
	}
}
