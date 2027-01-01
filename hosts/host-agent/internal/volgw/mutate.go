package volgw

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// MaxWriteBytes is the single-PUT cap (contract 4.3); larger goes through
// the upload protocol.
const MaxWriteBytes = 64 << 20

// WriteReq is one PUT write.
type WriteReq struct {
	Org, Volume string
	Base        volimg.CommitRef
	CommitID    string // minted by the CP; the gateway mints one when empty
	Path        string // index form
	Overwrite   bool
	Mode        uint32
}

// WriteResult is CommitOut plus the written file.
type WriteResult struct {
	CommitOut
	Path    string `json:"path"`
	Size    int64  `json:"size"`
	Version string `json:"version"`
}

// Write replaces or creates one file from body (at most MaxWriteBytes).
func (g *Gateway) Write(ctx context.Context, r WriteReq, body io.Reader) (*WriteResult, error) {
	if r.Path == "" {
		return nil, notAFile("", volimg.TypeDir)
	}
	data, err := io.ReadAll(io.LimitReader(body, MaxWriteBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > MaxWriteBytes {
		return nil, apiErr(413, "payload_too_large", "use the upload protocol above 64 MiB", nil)
	}
	if r.CommitID == "" {
		r.CommitID = volimg.NewID("vc")
	}
	if r.Mode == 0 {
		r.Mode = 0o644
	}
	// Store the full chunks first, in parallel: the file is then placed so
	// that each one is an image block and nothing is copied twice.
	t0 := time.Now()
	stored, err := g.storeChunks(ctx, r.Org, data)
	if err != nil {
		return nil, err
	}
	tChunks := time.Since(t0)
	unlock, err := g.lockCtx(ctx, r.Volume, "write", MutateLockWait)
	if err != nil {
		return nil, err
	}
	defer unlock()
	s, err := g.open(ctx, r.Org, r.Volume, r.Base, r.CommitID)
	if err != nil {
		return nil, err
	}
	s.steps.b = fmt.Appendf(nil, " write=%dB chunks=%dms%s", len(data), tChunks.Milliseconds(), s.steps.b)
	defer s.abort()
	if err := s.mkdirs(volimg.ParentOf(r.Path)); err != nil {
		return nil, err
	}
	if err := s.clear(r.Path, r.Overwrite, false); err != nil {
		return nil, err
	}
	e, err := volimg.WriteFile(s.fs, s.img, r.Path, s.attrs(uploadMode(r.Mode)), &volimg.BytesFile{Data: data, Stored: stored}, &s.ws)
	if err != nil {
		return nil, fsErr(err, r.Path)
	}
	s.touch(r.Path, s.vid())
	s.parents[volimg.ParentOf(r.Path)] = true
	out, err := s.finish(volimg.CommitDir(r.Org, r.Volume, r.CommitID), false)
	if err != nil {
		return nil, fsErr(err, r.Path)
	}
	return &WriteResult{CommitOut: out, Path: "/" + r.Path, Size: int64(e.Size), Version: volimg.VidString(s.vid())}, nil
}

func (g *Gateway) storeChunks(ctx context.Context, org string, data []byte) (map[int64]volimg.SHA, error) {
	stored := map[int64]volimg.SHA{}
	n := int64(len(data)) / volimg.BlockSize
	if n == 0 {
		return stored, nil
	}
	shas := make([]string, n)
	errs := make(chan error, n)
	sem := make(chan struct{}, 16)
	for k := int64(0); k < n; k++ {
		sem <- struct{}{}
		go func() {
			defer func() { <-sem }()
			errs <- volimg.Safely(func() error {
				sha, _, err := g.cfg.Store.Put(ctx, org, data[k*volimg.BlockSize:(k+1)*volimg.BlockSize])
				shas[k] = sha
				return err
			})
		}()
	}
	for k := int64(0); k < n; k++ {
		if err := <-errs; err != nil {
			return nil, err
		}
	}
	for k, s := range shas {
		if s == "" {
			stored[int64(k)] = volimg.SHA{} // an all-zero chunk is a hole
			continue
		}
		sha, _ := volimg.ParseSHA(s)
		stored[int64(k)] = sha
	}
	return stored, nil
}

// clear makes room at p: a missing p is fine; an existing file or symlink
// is removed when overwrite is set, else path_exists. A directory is never
// removed to make room: a write refuses it as not_a_file, a copy or move as
// is_a_directory (overwrite replaced whole trees with one file, silently).
// Every path removed is reported in s.overwritten.
func (s *session) clear(p string, overwrite, forCopy bool) error {
	e, err := s.fs.Stat(p)
	if err != nil {
		if errors.Is(err, syscall.ENOENT) {
			return nil
		}
		return fsErr(err, p)
	}
	if !overwrite {
		return pathExists(p)
	}
	if e.Type == volimg.TypeDir {
		if forCopy {
			return isADir(p)
		}
		return notAFile(p, e.Type)
	}
	if err := s.fs.Remove(p, false); err != nil {
		return fsErr(err, p)
	}
	s.removed[p] = true
	s.touch(p, s.vid())
	s.parents[volimg.ParentOf(p)] = true
	s.replaced(p)
	return nil
}

// replaced records one path an overwrite removed.
func (s *session) replaced(p string) {
	s.overwrittenCount++
	if len(s.overwritten) < volimg.MaxReports {
		s.overwritten = append(s.overwritten, volimg.Report{Path: "/" + p, Reason: "replaced"})
	}
}

// target is where a copy or move of src to dst lands. Like cp and mv, a dst
// that is a directory (or that the caller wrote with a trailing '/', into, or
// the root) receives src inside it under src's own name; a missing dst named
// with a trailing '/' is created as that directory.
func (s *session) target(src, dst string, into bool) (string, error) {
	if dst == "" {
		into = true
	}
	e, err := s.fs.Stat(dst)
	switch {
	case err == nil && e.Type == volimg.TypeDir:
		dst = volimg.Join(dst, volimg.BaseOf(src))
	case err == nil:
		if into {
			return "", notADir(dst)
		}
	case errors.Is(err, syscall.ENOENT):
		if into {
			if err := s.mkdirs(dst); err != nil {
				return "", err
			}
			dst = volimg.Join(dst, volimg.BaseOf(src))
		}
	default:
		return "", fsErr(err, dst)
	}
	if volimg.IsUnder(dst, src) {
		return "", badRequest("the destination is the source or inside it")
	}
	return dst, nil
}

// MutateOp is one entry of a POST mutate batch.
type MutateOp struct {
	// Conversion restores these after uploading children. Never grant set-id bits.
	Mode      uint32 `json:"mode,omitempty"`
	Mtime     int64  `json:"mtime,omitempty"`
	Target    string `json:"target,omitempty"`
	Op        string `json:"op"` // copy | move | remove | mkdirs
	Src       string `json:"src,omitempty"`
	Dst       string `json:"dst,omitempty"`
	Path      string `json:"path,omitempty"`
	Recursive bool   `json:"recursive,omitempty"`
	Overwrite bool   `json:"overwrite,omitempty"`
	// Into: dst names a directory to put src in (the caller wrote it with a
	// trailing '/'). A dst that already is a directory is one regardless.
	Into bool `json:"into,omitempty"`
}

// MutateReq is a POST mutate body.
type MutateReq struct {
	Org      string           `json:"org"`
	Volume   string           `json:"volume"`
	Base     volimg.CommitRef `json:"base"`
	CommitID string           `json:"commitId"`
	Ops      []MutateOp       `json:"ops"`
}

// Mutate applies copy/move/remove/mkdirs ops as one commit.
func (g *Gateway) Mutate(ctx context.Context, r MutateReq) (*CommitOut, error) {
	if len(r.Ops) == 0 || len(r.Ops) > 1000 {
		return nil, badRequest("1 to 1000 ops")
	}
	type cleanOp struct {
		MutateOp
		src, dst, path string
	}
	ops := make([]cleanOp, len(r.Ops))
	for i, op := range r.Ops {
		c := cleanOp{MutateOp: op}
		var err error
		switch op.Op {
		case "copy", "move":
			if c.src, err = volimg.CleanPath(op.Src); err == nil {
				c.dst, err = volimg.CleanPath(op.Dst)
			}
			if err == nil && c.src == "" {
				err = errors.New("the root cannot be copied or moved")
			}
			if err == nil && c.dst != "" && volimg.IsUnder(c.dst, c.src) {
				err = errors.New("dst is inside src")
			}
		case "remove":
			c.path, err = volimg.CleanPath(op.Path)
			if err == nil && c.path == "" {
				err = errors.New("the root cannot be removed")
			}
		case "restore_attrs", "restore_symlink":
			c.path, err = volimg.CleanPath(op.Path)
			if c.path == "" || op.Mode != uploadMode(op.Mode) || op.Mtime < 0 || op.Mtime > 9223372036854 {
				return nil, badRequest("invalid conversion path, mode or mtime")
			}
			if op.Op == "restore_symlink" && (op.Target == "" || strings.IndexByte(op.Target, 0) >= 0) {
				return nil, badRequest("invalid symlink target")
			}
		case "mkdirs":
			c.path, err = volimg.CleanPath(op.Path)
		default:
			err = fmt.Errorf("unknown op %q", op.Op)
		}
		if err != nil {
			return nil, badRequest(err.Error())
		}
		ops[i] = c
	}
	if r.CommitID == "" {
		r.CommitID = volimg.NewID("vc")
	}
	unlock, err := g.lockCtx(ctx, r.Volume, "mutate", MutateLockWait)
	if err != nil {
		return nil, err
	}
	defer unlock()
	s, err := g.open(ctx, r.Org, r.Volume, r.Base, r.CommitID)
	if err != nil {
		return nil, err
	}
	defer s.abort()
	for _, op := range ops {
		var err error
		switch op.Op {
		case "copy":
			err = s.copy(op.src, op.dst, op.Into, op.Recursive, op.Overwrite)
		case "move":
			err = s.move(op.src, op.dst, op.Into, op.Overwrite)
		case "remove":
			err = s.remove(op.path, op.Recursive)
		case "mkdirs":
			err = s.mkdirs(op.path)
		case "restore_attrs", "restore_symlink":
			err = s.restoreEntry(op.path, op.MutateOp)
		}
		if err != nil {
			return nil, err
		}
	}
	out, err := s.finish(volimg.CommitDir(r.Org, r.Volume, r.CommitID), false)
	if err != nil {
		return nil, fsErr(err, "")
	}
	return &out, nil
}

// restoreEntry is internal to volume conversion. Replacing a link must
// never follow its target or remove an unrelated entry.
func (s *session) restoreEntry(path string, op MutateOp) error {
	e, err := s.fs.Stat(path)
	if op.Op == "restore_symlink" {
		if err == nil {
			if e.Type != volimg.TypeSymlink {
				return badRequest("expected symlink at " + path)
			}
			if err = s.fs.Remove(path, false); err != nil {
				return fsErr(err, path)
			}
		} else if !errors.Is(err, syscall.ENOENT) {
			return fsErr(err, path)
		}
		a := s.attrs(0o777)
		a.MtimeNs = op.Mtime * 1_000_000
		if _, err = s.fs.Symlink(path, op.Target, a); err != nil {
			return fsErr(err, path)
		}
		s.parents[volimg.ParentOf(path)] = true
	} else {
		if err != nil {
			return fsErr(err, path)
		}
		if e.Type != volimg.TypeDir && (e.Type != volimg.TypeFile || e.Nlink > 1) {
			return badRequest("expected a directory or unlinked regular file at " + path)
		}
		a := volimg.AttrsOf(e)
		a.Mode, a.MtimeNs, a.CtimeNs = op.Mode, op.Mtime*1_000_000, s.nowNs
		if _, err = s.fs.SetAttr(path, a, false, nil); err != nil {
			return fsErr(err, path)
		}
	}
	s.touch(path, s.vid())
	return nil
}

func (s *session) remove(p string, recursive bool) error {
	e, err := s.fs.Stat(p)
	if err != nil {
		return fsErr(err, p)
	}
	if err := s.fs.Remove(p, recursive); err != nil {
		return fsErr(err, p)
	}
	if e.Type == volimg.TypeDir {
		s.removed[p] = true
	}
	s.touch(p, s.vid())
	s.parents[volimg.ParentOf(p)] = true
	return nil
}

func (s *session) move(src, dst string, into, overwrite bool) error {
	e, err := s.fs.Stat(src)
	if err != nil {
		return fsErr(err, src)
	}
	if err := s.mkdirs(volimg.ParentOf(dst)); err != nil {
		return err
	}
	if dst, err = s.target(src, dst, into); err != nil {
		return err
	}
	if err := s.clear(dst, overwrite, true); err != nil {
		return err
	}
	if err := s.fs.Rename(src, dst); err != nil {
		return fsErr(err, dst)
	}
	s.removed[src] = true
	s.touch(src, s.vid())
	if e.Type == volimg.TypeDir {
		s.walks[dst] = s.vid()
	}
	s.touch(dst, s.vid())
	s.parents[volimg.ParentOf(src)] = true
	s.parents[volimg.ParentOf(dst)] = true
	return nil
}

func (s *session) copy(src, dst string, into, recursive, overwrite bool) error {
	e, err := s.fs.Stat(src)
	if err != nil {
		return fsErr(err, src)
	}
	if e.Type == volimg.TypeDir && !recursive {
		return badRequest("src is a directory; set recursive")
	}
	if err := s.mkdirs(volimg.ParentOf(dst)); err != nil {
		return err
	}
	if dst, err = s.target(src, dst, into); err != nil {
		return err
	}
	if err := s.clear(dst, overwrite, true); err != nil {
		return err
	}
	if err := s.copyTree(src, dst, e, 0); err != nil {
		return fsErr(err, dst)
	}
	if e.Type == volimg.TypeDir {
		s.walks[dst] = s.vid()
	}
	s.touch(dst, s.vid())
	s.parents[volimg.ParentOf(dst)] = true
	return nil
}

// imageSource reads a file of the scratch image itself; clean blocks can be
// shared, blocks already copied up cannot.
func (s *session) imageSource(e *volimg.Entry) *volimg.ImageFile {
	return &volimg.ImageFile{Img: s.img, Entry: e, BlockSHA: func(i int64) (volimg.SHA, bool) {
		sha, dirty := s.img.CurrentSHA(i)
		return sha, !dirty
	}}
}

func (s *session) copyTree(src, dst string, e *volimg.Entry, depth int) error {
	if depth > 2048 {
		return errors.New("volgw: tree too deep")
	}
	switch e.Type {
	case volimg.TypeFile:
		out, err := volimg.WriteFile(s.fs, s.img, dst, volimg.AttrsOf(e), s.imageSource(e), &s.ws)
		if err != nil {
			return err
		}
		if len(e.Xattrs) > 0 {
			if _, err := s.fs.SetAttr(dst, volimg.AttrsOf(e), true, e.Xattrs); err != nil {
				return err
			}
		}
		_ = out
		return nil
	case volimg.TypeDir:
		if _, err := volimg.PutEntry(s.fs, dst, e); err != nil {
			return err
		}
		kids, err := s.fs.ReadDir(uint32(e.Ino))
		if err != nil {
			return err
		}
		inos := make([]uint32, len(kids))
		for i, k := range kids {
			inos[i] = k.Ino
		}
		ents, err := s.fs.IGetN(inos)
		if err != nil {
			return err
		}
		for i, k := range kids {
			if ents[i] == nil {
				continue
			}
			if err := s.copyTree(volimg.Join(src, k.Name), volimg.Join(dst, k.Name), ents[i], depth+1); err != nil {
				return err
			}
		}
		return nil
	default:
		_, err := volimg.PutEntry(s.fs, dst, e)
		return err
	}
}
