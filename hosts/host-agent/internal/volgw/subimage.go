package volgw

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// SubImageReq is the volume.gateway.subimage payload.
type SubImageReq struct {
	VolumeID string           `json:"volumeId"`
	OrgID    string           `json:"orgId"`
	Commit   volimg.CommitRef `json:"commit"`
	SubPath  string           `json:"subPath"`
	MaxBytes int64            `json:"maxBytes"`
}

// SubImageResult is its result.
type SubImageResult struct {
	ImageSha     string `json:"imageSha"`
	IndexSha     string `json:"indexSha"`
	SizeBytes    int64  `json:"sizeBytes"`
	ContentBytes int64  `json:"contentBytes"`
}

// SubImage derives an image that holds only the subtree at SubPath of a
// commit, re-rooted, so a sub_path mount cannot see (or reach) anything else.
// A missing SubPath gives an empty root. The result is cached in S3 under
// sub/<commit>/<sha256(subPath)>/ and every entry keeps its vid, so commits
// from the mount merge back with the same last-writer rules.
func (g *Gateway) SubImage(ctx context.Context, r SubImageReq) (*SubImageResult, error) {
	sub, err := volimg.CleanPath(r.SubPath)
	if err != nil || sub == "" {
		return nil, badRequest("subPath must name a directory below the root")
	}
	maxBytes := r.MaxBytes
	if maxBytes <= 0 {
		maxBytes = g.cfg.SubdirMaxBytes
	}
	st := g.cfg.Store
	dir := volimg.SubDir(r.OrgID, r.VolumeID, r.Commit.CommitID, sub)
	if res, err := g.cachedSub(ctx, dir, r.OrgID); err == nil {
		return res, nil
	}
	unlock := g.lock(r.VolumeID)
	defer unlock()
	// Looked again under the lock: a second request for the same image waits
	// here while the first builds it. Building it again would rewrite the
	// cached image.json and index.bin with different bytes (fresh
	// timestamps), under the sha the control plane already recorded from
	// the first build.
	if res, err := g.cachedSub(ctx, dir, r.OrgID); err == nil {
		return res, nil
	}
	srcIdx, err := volimg.LoadIndex(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, err
	}
	var entries []volimg.Entry
	var content int64
	rootEnt, rootOK, err := srcIdx.Lookup(ctx, sub)
	if err != nil {
		return nil, err
	}
	if rootOK && rootEnt.Type != volimg.TypeDir {
		return nil, notADir(sub)
	}
	if rootOK {
		var tooBig bool
		err = srcIdx.Walk(ctx, sub, func(e *volimg.Entry) bool {
			if e.Type == volimg.TypeFile {
				content += int64(e.Size)
				if content > maxBytes {
					tooBig = true
					return false
				}
			}
			entries = append(entries, *e)
			return true
		})
		if err != nil {
			return nil, err
		}
		if tooBig {
			return nil, apiErr(422, "sub_path_too_large", "the subdirectory is larger than a sub_path mount allows",
				map[string]any{"max_bytes": maxBytes, "bytes": content})
		}
	}
	srcMap, err := volimg.LoadImage(ctx, st, r.OrgID, r.VolumeID, r.Commit)
	if err != nil {
		return nil, err
	}
	emptyMap, emptyIdx, err := g.emptyFor(ctx, srcMap.Desc.SizeBytes)
	if err != nil {
		return nil, err
	}
	s, err := g.openOn(ctx, r.OrgID, r.VolumeID, volimg.CommitRef{CommitID: r.Commit.CommitID, SubPath: sub}, emptyMap, emptyIdx, r.Commit.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	// The empty image carries mkfs's lost+found at its root. The derived
	// root is the subdirectory, which has none unless it made one: left
	// there, the mount would show a stray directory and its first commit
	// would merge <subPath>/lost+found into the volume.
	hasLostFound := false
	for i := range entries {
		if entries[i].Path == volimg.Join(sub, "lost+found") {
			hasLostFound = true
		}
	}
	if !hasLostFound {
		if err := s.remove("lost+found", true); err != nil && !isPathNotFound(err) {
			return nil, fmt.Errorf("volgw: subimage: drop lost+found: %w", err)
		}
	}
	src := volimg.NewLayered(ctx, st, r.OrgID, srcMap, 1)
	blockSHA := func(i int64) (volimg.SHA, bool) {
		sha, _ := srcMap.BlockSHA(i)
		return sha, true
	}
	for i := range entries {
		e := &entries[i]
		rel := trimSub(e.Path, sub)
		if rel == "" {
			a := volimg.AttrsOf(e)
			if _, err := s.fs.SetAttr("", a, true, e.Xattrs); err != nil {
				return nil, err
			}
			s.touch("", e.Vid)
			continue
		}
		cp := *e
		cp.Path = rel
		if err := s.putFromSide(rel, &cp, src, blockSHA); err != nil {
			return nil, fmt.Errorf("volgw: subimage %s: %w", rel, err)
		}
		s.touch(rel, e.Vid)
	}
	co, err := s.finish(dir, true)
	if err != nil {
		return nil, err
	}
	return &SubImageResult{ImageSha: co.Commit.ImageSha, IndexSha: co.Commit.IndexSha, SizeBytes: co.Commit.SizeBytes, ContentBytes: content}, nil
}

func trimSub(p, sub string) string {
	if p == sub {
		return ""
	}
	return p[len(sub)+1:]
}

func (g *Gateway) cachedSub(ctx context.Context, dir, org string) (*SubImageResult, error) {
	img, err := g.cfg.Store.GetFile(ctx, dir+"/image.json")
	if err != nil {
		return nil, err
	}
	idx, err := g.cfg.Store.GetFile(ctx, dir+"/index.bin")
	if err != nil {
		return nil, err
	}
	d, err := volimg.ParseImageDesc(img)
	if err != nil {
		return nil, err
	}
	return &SubImageResult{ImageSha: volimg.Sum(img).String(), IndexSha: volimg.Sum(idx).String(), SizeBytes: d.SizeBytes}, nil
}

// emptyFor loads the canonical empty image whose size matches sizeBytes.
func (g *Gateway) emptyFor(ctx context.Context, sizeBytes int64) (*volimg.ImageMap, *volimg.Index, error) {
	if sizeBytes%(1<<30) != 0 {
		return nil, nil, fmt.Errorf("volgw: image size %d is not a whole GiB", sizeBytes)
	}
	dir := volimg.EmptyDir(int(sizeBytes >> 30))
	m, err := volimg.LoadImageAt(ctx, g.cfg.Store, volimg.PlatformOrg, dir, "")
	if err != nil {
		return nil, nil, apiErr(503, "unavailable", "the empty image for this size class is not built yet", nil)
	}
	x, err := volimg.LoadIndexAt(ctx, g.cfg.Store, volimg.PlatformOrg, dir, "")
	if err != nil {
		return nil, nil, apiErr(503, "unavailable", "the empty image for this size class is not built yet", nil)
	}
	return m, x, nil
}

// MkEmptyResult is the volume.gateway.mkempty result.
type MkEmptyResult struct {
	ImageSha  string `json:"imageSha"`
	IndexSha  string `json:"indexSha"`
	SizeBytes int64  `json:"sizeBytes"`
}

// MkEmpty builds the canonical empty ext4 image of a size class into
// _platform/empty/<GiB>/ (idempotent: an existing one is returned as-is).
// mke2fs runs on a local sparse file the host made itself, so no guest data
// is involved; the file index is then read back through pt-volfs.
func (g *Gateway) MkEmpty(ctx context.Context, sizeGiB int) (*MkEmptyResult, error) {
	if sizeGiB <= 0 || sizeGiB > 16384 {
		return nil, badRequest("bad size class")
	}
	st := g.cfg.Store
	dir := volimg.EmptyDir(sizeGiB)
	if res, err := g.cachedSub(ctx, dir, volimg.PlatformOrg); err == nil {
		return &MkEmptyResult{ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes}, nil
	}
	size := int64(sizeGiB) << 30
	scratch := g.cfg.ScratchDir
	if scratch == "" {
		scratch = os.TempDir()
	}
	if err := os.MkdirAll(scratch, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(scratch, "mkempty-"+strconv.Itoa(sizeGiB)+"-"+strconv.FormatInt(time.Now().UnixNano(), 36)+".img")
	defer os.Remove(path)
	cmd := exec.CommandContext(ctx, g.cfg.Helper, "mkfs", "--size", strconv.FormatInt(size, 10), "--out", path)
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("volgw: mkfs: %v: %s", err, out)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	// Upload every non-zero 1 MiB block; SEEK_DATA skips the holes.
	changes := map[int64]string{}
	buf := make([]byte, volimg.BlockSize)
	var off int64
	for off < size {
		data, err := unix.Seek(int(f.Fd()), off, unix.SEEK_DATA)
		if err != nil {
			break // ENXIO: no data past off
		}
		blk := data / volimg.BlockSize
		bo := blk * volimg.BlockSize
		if _, err := f.ReadAt(buf, bo); err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		sha, _, err := st.Put(ctx, volimg.PlatformOrg, buf)
		if err != nil {
			return nil, err
		}
		if sha != "" {
			changes[blk] = sha
		}
		off = bo + volimg.BlockSize
	}
	fsv, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: g.cfg.Helper}, f)
	if err != nil {
		return nil, err
	}
	uuid := fsv.Info.UUIDString()
	ops, err := volimg.FullIndex(fsv, [16]byte{})
	fsv.Kill()
	if err != nil {
		return nil, err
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
	imgRaw, imgSha := m.Encode()
	_ = imgRaw
	return &MkEmptyResult{ImageSha: imgSha, IndexSha: idx.Sha, SizeBytes: size}, nil
}

func isPathNotFound(err error) bool {
	var ae *Error
	return errors.As(err, &ae) && ae.Code == "path_not_found"
}
