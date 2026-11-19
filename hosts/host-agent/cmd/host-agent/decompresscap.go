package main

// Bounds on what a tenant's gzip may inflate to on the host.
//
// A build context (POST /v1/templates/from-build) and each template.patch file
// (POST /v1/templates/from-patch) are tenant-uploaded gzip. They were inflated
// with no size bound: `tar -xzf` as root into the build work dir and an
// io.Copy of the gunzip stream into the patch dir. A 5 GiB upload of zeros
// inflates ~1000x, so one build could fill the host disk that co-resident
// guests write to. Each is now cut at a bound the template could never exceed
// anyway (the org's template size cap; the source template's rootfs size), and
// the build or patch fails with a message saying so.

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
)

// minContextInflateBytes is the floor for a build context's inflated size, so a
// small per-org template cap never refuses an ordinary context.
const minContextInflateBytes int64 = 2 << 30

// contextInflateLimit is the most a build context may inflate to: the org's
// template size cap (maxSizeMb, 0 = uncapped admin) with a 2 GiB floor. A
// context bigger than the largest template the org may build cannot produce one.
func contextInflateLimit(maxSizeMb int) int64 {
	if maxSizeMb <= 0 {
		return 0
	}
	n := int64(maxSizeMb) << 20
	if n < minContextInflateBytes {
		return minContextInflateBytes
	}
	return n
}

// errInflateLimit is returned once a capped reader passes its limit.
var errInflateLimit = errors.New("decompressed size limit exceeded")

// cappedReader passes reads through until more than limit bytes went by, then
// fails every read with errInflateLimit. limit 0 means no bound.
type cappedReader struct {
	r        io.Reader
	limit    int64
	n        int64
	exceeded bool
}

func (c *cappedReader) Read(p []byte) (int, error) {
	if c.exceeded {
		return 0, errInflateLimit
	}
	if c.limit > 0 {
		if room := c.limit + 1 - c.n; int64(len(p)) > room {
			p = p[:room]
		}
	}
	n, err := c.r.Read(p)
	c.n += int64(n)
	if c.limit > 0 && c.n > c.limit {
		c.exceeded = true
		return 0, errInflateLimit
	}
	return n, err
}

// inflateLimitError is the operator- and tenant-facing message for a cut stream.
func inflateLimitError(what string, limit int64) error {
	return fmt.Errorf("%s decompresses past %d bytes (%d MiB), the most this template may hold", what, limit, limit>>20)
}

// gunzipCapped copies the gunzipped src into dst, refusing past limit bytes (0 = no bound).
func gunzipCapped(dst io.Writer, src io.Reader, limit int64, what string) error {
	zr, err := gzip.NewReader(src)
	if err != nil {
		return fmt.Errorf("gunzip %s: %w", what, err)
	}
	defer zr.Close()
	cr := &cappedReader{r: zr, limit: limit}
	if _, err := io.Copy(dst, cr); err != nil {
		if cr.exceeded {
			return inflateLimitError(what, limit)
		}
		return fmt.Errorf("decompress %s: %w", what, err)
	}
	return nil
}

// extractContextCapped extracts the gzip tarball at tgz into dir with tar,
// feeding it the gunzipped stream cut at limit (0 = no bound). run starts the
// command and waits for it (the build path passes its low-priority runner).
//
// The stream reaches tar only through filterContextTar, which re-writes the
// archive with regular files, directories and links and refuses anything else.
// tar runs as root here, so before this a context could carry a DEVICE NODE:
// tar mknod'ed it into the build dir and the agent then opened it as the
// Dockerfile (resolveBuildPath accepts any non-symlink inside the context).
// Reproduced on Dev 2026-11-16 with a char device 5:0 named Dockerfile:
// "dockerfile heredoc: open /tmp/aec-ctx-…/ctx/Dockerfile: no such device or
// address". As 1:5 (/dev/zero) the agent reads without end until it is
// OOM-killed; as a block device it reads — and expandHeredocs may rewrite in
// place — the host's disk or another tenant's volume device.
func extractContextCapped(tgz, dir string, limit int64, run func(*exec.Cmd) ([]byte, error)) ([]byte, error) {
	f, err := os.Open(tgz)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return nil, fmt.Errorf("gunzip build context: %w", err)
	}
	defer zr.Close()
	cr := &cappedReader{r: zr, limit: limit}
	pr, pw := io.Pipe()
	filtered := make(chan error, 1)
	go func() {
		ferr := filterContextTar(pw, cr, limit)
		pw.CloseWithError(ferr) // nil = clean EOF for tar
		filtered <- ferr
	}()
	cmd := lowPrioBuildCommand("tar", "-x", "-f", "-", "-C", dir)
	cmd.Stdin = pr
	out, err := run(cmd)
	pr.Close() // tar is gone: unblock a filter still writing to it
	ferr := <-filtered
	if cr.exceeded || errors.Is(ferr, errInflateLimit) {
		return out, inflateLimitError("build context", limit)
	}
	var ee *contextEntryError
	if errors.As(ferr, &ee) {
		return out, ee
	}
	if err != nil {
		return out, err
	}
	if ferr != nil && !errors.Is(ferr, io.ErrClosedPipe) {
		return out, fmt.Errorf("read build context: %w", ferr)
	}
	return out, nil
}

// contextEntryError names a build-context entry of a kind a context may not carry.
type contextEntryError struct {
	name string
	kind string
}

func (e *contextEntryError) Error() string {
	return fmt.Sprintf("build context entry %q is a %s: a context may hold only regular files, directories and links", e.name, e.kind)
}

func tarEntryKind(t byte) string {
	switch t {
	case tar.TypeChar:
		return "character device"
	case tar.TypeBlock:
		return "block device"
	case tar.TypeFifo:
		return "named pipe"
	default:
		return fmt.Sprintf("tar entry of type %q", t)
	}
}

// filterContextTar copies the tar stream src to dst entry by entry, keeping
// regular files, directories, symlinks and hard links and refusing any other
// kind (device nodes, FIFOs, unknown types) before tar ever sees it. Names,
// link targets, modes, owners and mtimes pass through unchanged, so tar
// extracts exactly what it did before; PAX records (xattrs, ACLs) and PAX
// global headers are dropped, as tar without --xattrs already ignored the
// former and the latter only ever carries metadata. A sparse entry is written out
// whole, so the file bytes written are capped at limit too (0 = no bound).
//
// tar parses only what this wrote, never the tenant's bytes, so no difference
// between Go's and GNU tar's header parsing can smuggle an entry past it.
func filterContextTar(dst io.Writer, src io.Reader, limit int64) error {
	tr := tar.NewReader(src)
	tw := tar.NewWriter(dst)
	var body int64
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		// An absolute or ".." name: pass it through and let tar apply its own
		// rules (strip the "/", skip the member), exactly as before.
		if err != nil && !(errors.Is(err, tar.ErrInsecurePath) && hdr != nil) {
			return fmt.Errorf("read build context tar: %w", err)
		}
		typ := hdr.Typeflag
		size := hdr.Size
		switch typ {
		case tar.TypeXGlobalHeader, 'V':
			// A PAX global header (`git archive` writes one with the commit id)
			// or a GNU volume label: metadata, never a file. Dropped.
			continue
		case tar.TypeReg, tar.TypeCont, tar.TypeGNUSparse:
			typ = tar.TypeReg
		case tar.TypeDir, tar.TypeSymlink, tar.TypeLink:
			size = 0
		default:
			return &contextEntryError{name: hdr.Name, kind: tarEntryKind(hdr.Typeflag)}
		}
		if size < 0 {
			return fmt.Errorf("build context entry %q has size %d", hdr.Name, size)
		}
		body += size
		if limit > 0 && body > limit {
			return errInflateLimit
		}
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: typ,
			Name:     hdr.Name,
			Linkname: hdr.Linkname,
			Size:     size,
			Mode:     hdr.Mode,
			Uid:      hdr.Uid,
			Gid:      hdr.Gid,
			Uname:    hdr.Uname,
			Gname:    hdr.Gname,
			ModTime:  hdr.ModTime,
		}); err != nil {
			return fmt.Errorf("build context entry %q: %w", hdr.Name, err)
		}
		if size > 0 {
			if _, err := io.CopyN(tw, tr, size); err != nil {
				return fmt.Errorf("build context entry %q: %w", hdr.Name, err)
			}
		}
	}
	return tw.Close()
}
