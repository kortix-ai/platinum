package volgw

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// MkRootfsReq is the volume.gateway.mkrootfs payload: build the seed image a
// root volume of one template and size starts from.
type MkRootfsReq struct {
	// Key names the seed under _platform/rootfs/<Key>/ (template id, build
	// and size, chosen by the control plane).
	Key     string `json:"key"`
	Source  string `json:"source"` // the template's rootfs.ext4 on this host
	SizeGiB int    `json:"sizeGiB"`
}

// MkRootfsResult is its result.
type MkRootfsResult struct {
	ImageSha       string `json:"imageSha"`
	IndexSha       string `json:"indexSha"`
	SizeBytes      int64  `json:"sizeBytes"`
	Blocks         int    `json:"blocks"`
	UploadedBlocks int    `json:"uploadedBlocks"`
	UploadedBytes  int64  `json:"uploadedBytes"`
	Files          int    `json:"files"`
	DurationMs     int64  `json:"durationMs"`
}

var rootfsKeyRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`)

// RootfsDir is the directory of a root-volume seed image.
func RootfsDir(key string) string { return volimg.PlatformOrg + "/rootfs/" + key }

// MkRootfs turns a template rootfs into a volume image: grown to the
// sandbox's disk size, given a journal (a root filesystem is committed while
// the guest runs, and a host crash must leave something a replay can finish),
// its 1 MiB blocks stored once under _platform (shared by every root volume
// of the template; identical blocks of other templates dedupe), and its file
// index built. Idempotent: an existing seed is returned as-is.
func (g *Gateway) MkRootfs(ctx context.Context, r MkRootfsReq) (*MkRootfsResult, error) {
	if !rootfsKeyRE.MatchString(r.Key) || r.SizeGiB <= 0 || r.SizeGiB > 16384 {
		return nil, badRequest("bad rootfs seed key or size")
	}
	if g.cfg.ImageTool == nil {
		return nil, errors.New("volgw: mkrootfs: no image tool configured")
	}
	t0 := time.Now()
	st := g.cfg.Store
	dir := RootfsDir(r.Key)
	if res, err := g.cachedSub(ctx, dir, volimg.PlatformOrg); err == nil {
		return &MkRootfsResult{ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes}, nil
	}
	fi, err := os.Stat(r.Source)
	if err != nil {
		return nil, fmt.Errorf("volgw: mkrootfs: template rootfs: %w", err)
	}
	// Never smaller than the template (a create's disk size only grows it).
	size := max(int64(r.SizeGiB)<<30, (fi.Size()+(1<<30)-1)>>30<<30)
	scratch := g.cfg.ScratchDir
	if scratch == "" {
		scratch = os.TempDir()
	}
	if err := os.MkdirAll(scratch, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(scratch, "mkrootfs-"+strconv.FormatInt(time.Now().UnixNano(), 36)+".img")
	defer os.Remove(path)
	if out, err := exec.CommandContext(ctx, "cp", "--reflink=auto", "--sparse=always", r.Source, path).CombinedOutput(); err != nil {
		return nil, fmt.Errorf("volgw: mkrootfs: cp: %v: %s", err, strings.TrimSpace(string(out)))
	}
	tool := func(argv ...string) (string, error) {
		out, err := g.cfg.ImageTool(ctx, path, argv...)
		if err != nil {
			return "", fmt.Errorf("volgw: mkrootfs: %s: %w: %s", argv[0], err, strings.TrimSpace(string(out)))
		}
		return string(out), nil
	}
	if err := os.Truncate(path, size); err != nil {
		return nil, err
	}
	// e2fsck exits 1 when it corrected something; resize2fs wants a checked fs.
	var ee *exec.ExitError
	if _, err := tool("e2fsck", "-fy", path); err != nil && !(errors.As(err, &ee) && ee.ExitCode() == 1) {
		return nil, err
	}
	if _, err := tool("resize2fs", path); err != nil {
		return nil, err
	}
	head, err := tool("dumpe2fs", "-h", path)
	if err != nil {
		return nil, err
	}
	if !strings.Contains(head, "has_journal") {
		if _, err := tool("tune2fs", "-O", "has_journal", path); err != nil {
			return nil, err
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	// Every allocated 1 MiB block, uploaded in parallel; SEEK_DATA skips holes.
	var blocks []int64
	for off := int64(0); off < size; {
		data, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err != nil {
			break // ENXIO: no data past off
		}
		blk := data / volimg.BlockSize
		blocks = append(blocks, blk)
		off = (blk + 1) * volimg.BlockSize
	}
	var (
		mu       sync.Mutex
		changes  = map[int64]string{}
		uploaded int
		upBytes  int64
		firstErr error
	)
	work := make(chan int64)
	var wg sync.WaitGroup
	par := g.cfg.Parallelism
	if par <= 0 || par > 32 {
		par = 32
	}
	for i := 0; i < par; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			buf := make([]byte, volimg.BlockSize)
			for blk := range work {
				if _, err := f.ReadAt(buf, blk*volimg.BlockSize); err != nil && !errors.Is(err, io.EOF) {
					mu.Lock()
					firstErr = errors.Join(firstErr, err)
					mu.Unlock()
					continue
				}
				sha, up, err := st.Put(ctx, volimg.PlatformOrg, buf)
				mu.Lock()
				if err != nil {
					firstErr = errors.Join(firstErr, err)
				} else if sha != "" {
					changes[blk] = sha
					if up {
						uploaded++
						upBytes += volimg.BlockSize
					}
				}
				mu.Unlock()
			}
		}()
	}
	for _, b := range blocks {
		work <- b
	}
	close(work)
	wg.Wait()
	if firstErr != nil {
		return nil, fmt.Errorf("volgw: mkrootfs: upload: %w", firstErr)
	}
	fsv, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: g.cfg.Helper}, f)
	if err != nil {
		return nil, err
	}
	uuid := fsv.Info.UUIDString()
	ops, err := volimg.FullIndex(ctx, fsv, [16]byte{})
	fsv.Kill()
	if err != nil {
		return nil, fmt.Errorf("volgw: mkrootfs: index: %w", err)
	}
	m, segs := volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: volimg.FSBlockSize, UUID: uuid}).With(changes)
	if _, err := volimg.SaveImage(ctx, st, volimg.PlatformOrg, dir, m, segs); err != nil {
		return nil, err
	}
	idx, err := volimg.WriteIndex(ctx, st, volimg.PlatformOrg, nil, ops)
	if err != nil {
		return nil, err
	}
	if err := volimg.SaveIndex(ctx, st, dir, idx); err != nil {
		return nil, err
	}
	_, imgSha := m.Encode()
	res := &MkRootfsResult{ImageSha: imgSha, IndexSha: idx.Sha, SizeBytes: size, Blocks: len(changes),
		UploadedBlocks: uploaded, UploadedBytes: upBytes, Files: len(ops), DurationMs: time.Since(t0).Milliseconds()}
	if g.cfg.Logf != nil {
		g.cfg.Logf("[volgw] mkrootfs %s: blocks=%d uploaded=%d (%d MiB) entries=%d in %s", r.Key, res.Blocks, uploaded, upBytes>>20, len(ops), time.Since(t0).Round(time.Millisecond))
	}
	return res, nil
}
