package volimg

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

// TestDedupeStudy measures where the stored size of format 2 data goes, on a
// directory of workspaces written in order as one org would write them:
// PT_DEDUPE_STUDY names a directory whose subdirectories ws1, ws2, ... are
// the volumes. Every regular file is cut with the chunker, a chunk the org
// already holds is deduplicated, a new one is added to a pack and the packs
// are framed and compressed by the real PackBuilder. The report gives, per
// file class, the logical bytes, the unique raw bytes after exact dedup and
// the stored bytes (frames plus pack footers), for each combination of CDC
// bounds, frame size, zstd level and commit size in PT_DEDUPE_CONFIGS
// ("cdc=8/32/256,frame=256,level=2,commit=0;..."; commit is the KiB of new
// chunks a commit writes before its pack is sealed, 0 for one pack per 8 MiB).
func TestDedupeStudy(t *testing.T) {
	dir := os.Getenv("PT_DEDUPE_STUDY")
	if dir == "" {
		t.Skip("PT_DEDUPE_STUDY is not set")
	}
	cfgs := parseStudyConfigs(t, os.Getenv("PT_DEDUPE_CONFIGS"))
	wss, _ := filepath.Glob(filepath.Join(dir, "ws*"))
	sort.Strings(wss)
	byCDC := map[string][]studyCfg{}
	var cdcOrder []string
	for _, c := range cfgs {
		k := fmt.Sprint(c.cdc)
		if _, ok := byCDC[k]; !ok {
			cdcOrder = append(cdcOrder, k)
		}
		byCDC[k] = append(byCDC[k], c)
	}
	for _, k := range cdcOrder {
		group := byCDC[k]
		st := studyChunkAll(t, wss, group[0].cdc)
		t.Logf("CDC %+v: %d files, logical %s, unique raw %s in %d chunks (D_exact %.2fx), zero-chunk bytes referenced %s",
			group[0].cdc, st.files, mb(st.logical), mb(st.uniqueRaw), len(st.chunks), float64(st.logical)/float64(st.uniqueRaw), mb(st.zeroRef))
		st.sizeDist(t)
		for _, c := range group {
			st.compress(t, c)
		}
		st.close()
	}
}

type studyCfg struct {
	cdc    CDCParams
	frame  int
	level  zstd.EncoderLevel
	commit int
}

func parseStudyConfigs(t *testing.T, s string) []studyCfg {
	if s == "" {
		s = "cdc=8/32/256,frame=256,level=2,commit=0"
	}
	var out []studyCfg
	for _, one := range strings.Split(s, ";") {
		c := studyCfg{cdc: FileCDC, frame: 256, level: zstd.SpeedDefault}
		for _, kv := range strings.Split(one, ",") {
			k, v, _ := strings.Cut(strings.TrimSpace(kv), "=")
			switch k {
			case "cdc":
				p := strings.Split(v, "/")
				if len(p) != 3 {
					t.Fatalf("bad cdc %q", v)
				}
				n := func(i int) int { x, _ := strconv.Atoi(p[i]); return x << 10 }
				c.cdc = CDCParams{Min: n(0), Avg: n(1), Max: n(2)}
			case "frame":
				c.frame, _ = strconv.Atoi(v)
			case "level":
				x, _ := strconv.Atoi(v)
				c.level = zstd.EncoderLevel(x)
			case "commit":
				c.commit, _ = strconv.Atoi(v)
			}
		}
		out = append(out, c)
	}
	return out
}

type studyMeta struct {
	sha   SHA
	class string
	off   int64
	n     int
	ws    int
}

type studyState struct {
	files      int
	logical    int64
	uniqueRaw  int64
	zeroRef    int64
	chunks     []studyMeta
	spill      *os.File
	classLog   map[string]int64
	classRaw   map[string]int64
	classN     map[string]int
	classSpans map[string]int64
	wsLog      map[int]int64
	wsRaw      map[int]int64
	wsBoundry  map[int]int // index in chunks where ws i's chunks start
}

func (s *studyState) close() { name := s.spill.Name(); s.spill.Close(); os.Remove(name) }

func studyClass(rel string) string {
	l := strings.ToLower(rel)
	switch {
	case strings.Contains(l, "/.git/objects/pack/") && strings.HasSuffix(l, ".idx"):
		return "git-idx"
	case strings.Contains(l, "/.git/objects/pack/"):
		return "git-pack"
	case strings.Contains(l, "/.git/objects/"):
		return "git-loose"
	case strings.Contains(l, "/.git/"):
		return "git-other"
	case strings.HasSuffix(l, ".node") || strings.HasSuffix(l, ".so") || strings.Contains(l, ".so.") || strings.HasSuffix(l, ".wasm"):
		return "native-bin"
	case strings.Contains(l, "/node_modules/"):
		return "node_modules"
	case strings.Contains(l, "/venv/"):
		return "py-venv"
	case strings.Contains(l, "/build/"):
		return "random-bin"
	case strings.Contains(l, "/data/"):
		return "data"
	case strings.Contains(l, "/dist/"):
		return "build-out"
	}
	return "src"
}

func studyChunkAll(t *testing.T, wss []string, p CDCParams) *studyState {
	spill, err := os.CreateTemp(os.Getenv("PT_DEDUPE_TMP"), "dedupe-study-*")
	if err != nil {
		t.Fatal(err)
	}
	s := &studyState{spill: spill, classLog: map[string]int64{}, classRaw: map[string]int64{}, classN: map[string]int{}, classSpans: map[string]int64{},
		wsLog: map[int]int64{}, wsRaw: map[int]int64{}, wsBoundry: map[int]int{}}
	ck := NewChunker(p)
	// PT_DEDUPE_PACKAWARE cuts git packs at object boundaries (what the
	// planner does); PT_DEDUPE_PACKCDC="min/avg/max" (KiB) overrides GitPackCDC.
	packAware := os.Getenv("PT_DEDUPE_PACKAWARE") != ""
	if v := os.Getenv("PT_DEDUPE_PACKCDC"); v != "" {
		var a, b, c int
		if _, err := fmt.Sscanf(v, "%d/%d/%d", &a, &b, &c); err != nil {
			t.Fatalf("PT_DEDUPE_PACKCDC=%q: %v", v, err)
		}
		defer func(old CDCParams) { GitPackCDC = old }(GitPackCDC)
		GitPackCDC = CDCParams{Min: a << 10, Avg: b << 10, Max: c << 10}
	}
	if v := os.Getenv("PT_DEDUPE_MINSPLIT"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil {
			t.Fatalf("PT_DEDUPE_MINSPLIT=%q: %v", v, err)
		}
		defer func(old int) { gitPackMinSplit = old }(gitPackMinSplit)
		gitPackMinSplit = n
	}
	seen := map[SHA]bool{}
	var off int64
	zero := make([]byte, p.Max)
	for wi, root := range wss {
		s.wsBoundry[wi] = len(s.chunks)
		err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || !d.Type().IsRegular() {
				return nil
			}
			f, err := os.Open(path)
			if err != nil {
				return nil
			}
			defer f.Close()
			rel, _ := filepath.Rel(filepath.Dir(root), path)
			class := studyClass("/" + rel)
			s.files++
			// spans is how many recipe spans the chunk takes (a chunk of one
			// range takes one, wherever it is).
			stream := func(r io.Reader, fn func(c []byte, spans int) error) error {
				return ck.Stream(r, func(c []byte) error { return fn(c, 1) })
			}
			if packAware {
				stream = func(r io.Reader, fn func(c []byte, spans int) error) error {
					return ck.StreamParts(r, nil, func(c []byte, from []StreamRange) error { return fn(c, len(from)) })
				}
			}
			return stream(f, func(c []byte, spans int) error {
				s.classSpans[class] += int64(spans)
				s.logical += int64(len(c))
				s.classLog[class] += int64(len(c))
				s.wsLog[wi] += int64(len(c))
				sha := Sum(c)
				if allZero(c, zero) {
					s.zeroRef += int64(len(c))
				}
				if seen[sha] {
					return nil
				}
				seen[sha] = true
				if _, err := spill.Write(c); err != nil {
					return err
				}
				s.chunks = append(s.chunks, studyMeta{sha: sha, class: class, off: off, n: len(c), ws: wi})
				off += int64(len(c))
				s.uniqueRaw += int64(len(c))
				s.classRaw[class] += int64(len(c))
				s.classN[class]++
				s.wsRaw[wi] += int64(len(c))
				return nil
			})
		})
		if err != nil && err != io.EOF {
			t.Fatal(err)
		}
	}
	return s
}

func allZero(b, zero []byte) bool {
	for len(b) > 0 {
		n := min(len(b), len(zero))
		if string(b[:n]) != string(zero[:n]) {
			return false
		}
		b = b[n:]
	}
	return true
}

func mb(n int64) string { return fmt.Sprintf("%.1f MB", float64(n)/1e6) }

func (s *studyState) sizeDist(t *testing.T) {
	var ns []int
	for _, c := range s.chunks {
		ns = append(ns, c.n)
	}
	sort.Ints(ns)
	q := func(p float64) int { return ns[int(p*float64(len(ns)-1))] }
	small := 0
	for _, n := range ns {
		if n < 4<<10 {
			small++
		}
	}
	t.Logf("  unique chunk size p10=%d p50=%d p90=%d p99=%d; %.1f%% of unique chunks are under 4 KiB", q(.1), q(.5), q(.9), q(.99), 100*float64(small)/float64(len(ns)))
	var classes []string
	for c := range s.classLog {
		classes = append(classes, c)
	}
	sort.Strings(classes)
	for _, c := range classes {
		t.Logf("  class %-13s logical %9s unique %9s in %6d chunks, %7d spans (%.0f per MiB) D_exact %5.2fx", c, mb(s.classLog[c]), mb(s.classRaw[c]), s.classN[c], s.classSpans[c], float64(s.classSpans[c])/(float64(s.classLog[c])/(1<<20)), float64(s.classLog[c])/float64(max(s.classRaw[c], 1)))
	}
	for i := 0; i < len(s.wsLog); i++ {
		t.Logf("  ws%d logical %9s new unique %9s", i+1, mb(s.wsLog[i]), mb(s.wsRaw[i]))
	}
}

func (s *studyState) compress(t *testing.T, c studyCfg) {
	if c.level != 0 {
		e, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(c.level), zstd.WithEncoderConcurrency(1), zstd.WithLowerEncoderMem(true))
		if err != nil {
			t.Fatal(err)
		}
		frameEncOverride = e
	}
	defer func() { frameEncOverride = nil }()
	var newBytes int64
	t0 := time.Now()
	classStored := map[string]float64{}
	var stored, footers, packs, frames int64
	var pb *PackBuilder
	var pbMeta []studyMeta
	flush := func() {
		if pb == nil || pb.Count() == 0 {
			return
		}
		level := frameLevelTail
		if c.level == 0 {
			// level=0 runs the production policy (packLevel) per write.
			level = packLevel(pb.Len() >= PackTarget, false, newBytes)
		}
		body, _, refs := pb.FinishAt(level)
		packs++
		seenFrame := map[uint64]bool{}
		var fsum int64
		for i, r := range refs {
			if !seenFrame[r.Off] {
				seenFrame[r.Off] = true
				fsum += int64(r.Stored)
				frames++
			}
			classStored[pbMeta[i].class] += float64(r.Stored) * float64(r.Raw) / float64(r.FrameRaw)
		}
		stored += int64(len(body))
		footers += int64(len(body)) - fsum
		pb, pbMeta = nil, nil
	}
	buf := make([]byte, c.cdc.Max)
	var sinceCommit int64
	wsAt := map[int]bool{}
	for _, b := range s.wsBoundry {
		wsAt[b] = true
	}
	for i, m := range s.chunks {
		if wsAt[i] {
			flush()
			sinceCommit, newBytes = 0, 0
		}
		if pb == nil {
			pb = newPackBuilder(c.frame << 10)
		}
		raw := buf[:m.n]
		if _, err := s.spill.ReadAt(raw, m.off); err != nil {
			t.Fatal(err)
		}
		pb.Add(m.sha, raw)
		pbMeta = append(pbMeta, m)
		sinceCommit += int64(m.n)
		newBytes += int64(m.n)
		if pb.Len() >= PackTarget || (c.commit > 0 && sinceCommit >= int64(c.commit)<<10) {
			flush()
			sinceCommit = 0
			if c.commit > 0 {
				newBytes = 0
			}
		}
	}
	flush()
	t.Logf("CONFIG cdc=%d/%d/%d frame=%dK level=%d commit=%dKiB: stored %s (frames %s + footers %s) in %d packs %d frames; stored ratio %.2fx = D_exact %.2fx x C %.2fx; compress %.1fs (%.0f MB/s)",
		c.cdc.Min>>10, c.cdc.Avg>>10, c.cdc.Max>>10, c.frame, c.level, c.commit, mb(stored), mb(stored-footers), mb(footers), packs, frames,
		float64(s.logical)/float64(stored), float64(s.logical)/float64(s.uniqueRaw), float64(s.uniqueRaw)/float64(stored),
		time.Since(t0).Seconds(), float64(s.uniqueRaw)/1e6/time.Since(t0).Seconds())
	var classes []string
	for k := range classStored {
		classes = append(classes, k)
	}
	sort.Strings(classes)
	for _, k := range classes {
		t.Logf("    %-13s unique %9s stored %9s C %5.2fx; of whole-corpus stored %4.1f%%", k, mb(s.classRaw[k]), mb(int64(classStored[k])),
			float64(s.classRaw[k])/classStored[k], 100*classStored[k]/float64(stored))
	}
}
