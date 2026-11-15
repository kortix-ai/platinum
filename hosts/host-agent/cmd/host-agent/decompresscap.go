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
	cmd := lowPrioBuildCommand("tar", "-x", "-f", "-", "-C", dir)
	cmd.Stdin = cr
	out, err := run(cmd)
	if cr.exceeded {
		return out, inflateLimitError("build context", limit)
	}
	return out, err
}
