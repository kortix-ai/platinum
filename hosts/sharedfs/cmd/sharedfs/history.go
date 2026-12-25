package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// sharedfs versions / sharedfs restore: earlier contents of a file or directory.
//
//	sharedfs versions -metad A -vol V [-sha] PATH
//	sharedfs restore  -metad A -vol V -at STAMP|TIME|AGO PATH DEST
//
// versions lists every content PATH has had that history GC kept, oldest
// first: its stamp, the read point to restore it from, metad's time of the
// change, size and (with -sha) the sha256 of the bytes. restore copies PATH
// (a file or a whole directory tree) as of a read point to DEST, through a
// read-only time-travel session; DEST may be inside a mount, which makes
// the old content the newest version (itself recoverable).
//
// What is recoverable: every version newer than the last metad-gc cutoff
// (default -keep 24h; nothing runs it unless someone does), plus the
// version current at that cutoff and at each snapshot or fork stamp.
// Anything older reports no read point and restore at it fails ESTALE.
func init() {
	register("versions", runVersions)
	register("restore", runRestore)
}

// hcli: the wire client of these commands; never creates a volume.
func hdial(addr string, pins *sfstls.Pins, vol, at string) (*mcli, error) {
	nc, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err == nil && pins != nil {
		nc, err = pins.Client(nc, 5*time.Second)
	}
	if err != nil {
		return nil, err
	}
	var eb [8]byte
	rand.Read(eb[:])
	h := wire2.HelloAt{Hello: wire2.Hello{Volume: vol, ClientID: "sfs-history-" + hex.EncodeToString(eb[:4]), Epoch: hex.EncodeToString(eb[:])}, AtStamp: at}
	if err := wire.WriteFrame(nc, wire2.FHello, h); err != nil {
		return nil, err
	}
	br := bufio.NewReaderSize(nc, 256<<10)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil {
		return nil, err
	}
	if typ != wire2.FHelloOK {
		nc.Close()
		return nil, fmt.Errorf("%s", js)
	}
	c := &mcli{nc: nc, wait: map[uint64]chan *wire2.RespL{}, dead: make(chan struct{})}
	json.Unmarshal(js, &c.hello)
	go func() {
		defer close(c.dead)
		for {
			typ, js, pl, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			if typ != wire2.FResp {
				continue
			}
			var r wire2.RespL
			json.Unmarshal(js, &r)
			if r.DataLen > 0 {
				r.Data = pl[:r.DataLen]
			}
			c.mu.Lock()
			ch := c.wait[r.ID]
			delete(c.wait, r.ID)
			c.mu.Unlock()
			if ch != nil {
				ch <- &r
			}
		}
	}()
	return c, nil
}

func (c *mcli) ok(r wire2.ReqL) (*wire2.RespL, error) {
	resp, err := c.doL(r)
	if err != nil {
		return nil, err
	}
	if resp.Errno != 0 {
		return resp, fmt.Errorf("%s: errno %d %s", r.Op, resp.Errno, resp.Detail)
	}
	return resp, nil
}

// resolve: the parent dir inode and last name of a volume path ("" name = root).
func (c *mcli) resolve(p string) (uint64, string, error) {
	parts := strings.FieldsFunc(p, func(r rune) bool { return r == '/' })
	dir := uint64(wire2.RootIno)
	if len(parts) == 0 {
		return 0, "", nil
	}
	for _, n := range parts[:len(parts)-1] {
		r, err := c.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: dir, Name: n}})
		if err != nil {
			return 0, "", fmt.Errorf("%s: %v", n, err)
		}
		dir = r.Inode.Ino
	}
	return dir, parts[len(parts)-1], nil
}

type histFlags struct {
	metad, http, vol, pins string
	tc                     *sfstls.Pins // from pins (load)
	hc                     *http.Client
}

func (h *histFlags) bind(fs *flag.FlagSet) {
	fs.StringVar(&h.metad, "metad", "127.0.0.1:7600", "metad ops addr")
	fs.StringVar(&h.http, "http", "", "metad chunk HTTP addr (default: metad host:7601)")
	fs.StringVar(&h.vol, "vol", "", "volume")
	fs.StringVar(&h.pins, "tls-pins", os.Getenv("PT_SHAREDFS_TLS_PINS"), "pins file (PEM, the metads' certificates): talk to metad over TLS verified against it (default $PT_SHAREDFS_TLS_PINS)")
}

// load reads -tls-pins after the flags are parsed.
func (h *histFlags) load() error {
	h.hc = &http.Client{Timeout: 60 * time.Second}
	if h.pins == "" {
		return nil
	}
	pins, err := sfstls.OpenPins(h.pins)
	if err != nil {
		return err
	}
	d := &net.Dialer{Timeout: 10 * time.Second}
	h.tc = pins
	h.hc.Transport = &http.Transport{DialContext: d.DialContext, DialTLSContext: pins.DialTLS(d.DialContext, 0)}
	return nil
}

func (h *histFlags) httpBase() string {
	if h.http != "" {
		return sfstls.HTTPBase(h.http, h.tc != nil)
	}
	host, _, _ := net.SplitHostPort(h.metad)
	return sfstls.HTTPBase(net.JoinHostPort(host, "7601"), h.tc != nil)
}

func runVersions(args []string) error {
	fs := flag.NewFlagSet("versions", flag.ExitOnError)
	var h histFlags
	h.bind(fs)
	withSha := fs.Bool("sha", false, "also read each version and print its sha256")
	fs.Parse(args)
	if err := h.load(); err != nil {
		return err
	}
	if fs.NArg() != 1 || h.vol == "" {
		return fmt.Errorf("usage: sharedfs versions -metad A -vol V [-sha] PATH")
	}
	c, err := hdial(h.metad, h.tc, h.vol, "")
	if err != nil {
		return err
	}
	defer c.nc.Close()
	dir, name, err := c.resolve(fs.Arg(0))
	if err != nil {
		return err
	}
	if name == "" {
		return fmt.Errorf("the root has no versions of its own: name a path inside it")
	}
	r, err := c.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OVersions, Parent: dir, Name: name}})
	if err != nil {
		return err
	}
	fmt.Printf("%-4s %-20s %-20s %-29s %10s  %s\n", "#", "stamp", "restore-at", "changed (metad time)", "size", "content")
	for i, v := range r.Versions {
		if v.Gone {
			fmt.Printf("%-4d %-20s %-20s %-29s %10s  deleted\n", i, v.Stamp, "-", "", "")
			continue
		}
		in := v.Inode
		at := v.At
		if at == "" {
			at = "(collected)"
		}
		what := fmt.Sprintf("%s ino=%d ver=%d", typeName(in.Type), in.Ino, in.Ver)
		if *withSha && in.Type == "f" && v.At != "" {
			if sum, err := h.fileSha(v.At, dir, name); err == nil {
				what += " sha256=" + sum
			} else {
				what += " sha256=? (" + err.Error() + ")"
			}
		}
		fmt.Printf("%-4d %-20s %-20s %-29s %10d  %s\n", i, v.Stamp, at, time.Unix(0, in.Ctime).UTC().Format(time.RFC3339Nano), in.Size, what)
	}
	return nil
}

func typeName(t string) string {
	switch t {
	case "d":
		return "dir"
	case "l":
		return "symlink"
	}
	return "file"
}

func (h *histFlags) fileSha(at string, dir uint64, name string) (string, error) {
	s, err := hdial(h.metad, h.tc, h.vol, at)
	if err != nil {
		return "", err
	}
	defer s.nc.Close()
	r, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: dir, Name: name}})
	if err != nil {
		return "", err
	}
	sum := sha256.New()
	if err := h.copyFile(s, r.Inode, sum); err != nil {
		return "", err
	}
	return hex.EncodeToString(sum.Sum(nil)), nil
}

// copyFile writes the content of in (as of the session's point) to w.
func (h *histFlags) copyFile(s *mcli, in *wire2.Inode, w io.Writer) error {
	if in.NChunks == 0 {
		if int64(len(in.Inline)) != in.Size {
			return fmt.Errorf("ino %d: inline %d bytes, size %d", in.Ino, len(in.Inline), in.Size)
		}
		_, err := w.Write(in.Inline)
		return err
	}
	var shas []string
	if in.NChunks == 1 && in.C1 != "" {
		shas = []string{in.C1}
	}
	for len(shas) < in.NChunks {
		r, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino, Ver: in.Ver, From: len(shas), Limit: 4096}})
		if err != nil {
			return err
		}
		if len(r.Chunks) == 0 {
			return fmt.Errorf("ino %d ver %d: short chunk list", in.Ino, in.Ver)
		}
		shas = append(shas, r.Chunks...)
	}
	var off int64
	for i := int64(0); off < in.Size; i++ {
		want := min(int64(wire2.ChunkSize), in.Size-off)
		var b []byte
		if int(i) < in.NChunks {
			raw, err := h.getChunk(shas[i])
			if err != nil {
				return err
			}
			b = raw
		}
		if int64(len(b)) > want {
			b = b[:want]
		}
		if _, err := w.Write(b); err != nil {
			return err
		}
		if pad := want - int64(len(b)); pad > 0 { // short chunk or hole: zeros
			if _, err := w.Write(make([]byte, pad)); err != nil {
				return err
			}
		}
		off += want
	}
	return nil
}

func (h *histFlags) getChunk(sha string) ([]byte, error) {
	var last error
	for try := 0; try < 5; try++ {
		req, _ := http.NewRequestWithContext(context.Background(), "GET", h.httpBase()+"/chunk/"+sha, nil)
		resp, err := h.hc.Do(req)
		if err == nil {
			b, rerr := io.ReadAll(resp.Body)
			resp.Body.Close()
			if rerr == nil && resp.StatusCode == 200 {
				return dedupe.Verify(sha, b)
			}
			err = fmt.Errorf("GET chunk %.12s: HTTP %d %v", sha, resp.StatusCode, rerr)
		}
		last = err
		time.Sleep(time.Duration(try+1) * 200 * time.Millisecond)
	}
	return nil, last
}

// readPoint: -at as a stamp (20 hex digits), an RFC 3339 time, or an age
// ("90s", "2h": that long ago). For a file a time picks the newest version
// metad changed at or before it (exact, metad's clock); otherwise metad maps
// the time with its version clock (FDB: approximate, about 1-2 % of the age).
func (h *histFlags) readPoint(at, path string) (string, error) {
	if len(at) == 20 {
		if _, err := hex.DecodeString(at); err == nil {
			return at, nil
		}
	}
	var t time.Time
	if d, err := time.ParseDuration(at); err == nil {
		t = time.Now().Add(-d)
	} else if t, err = time.Parse(time.RFC3339Nano, at); err != nil {
		return "", fmt.Errorf("-at %q: not a stamp, an RFC 3339 time or a duration", at)
	}
	c, err := hdial(h.metad, h.tc, h.vol, "")
	if err != nil {
		return "", err
	}
	defer c.nc.Close()
	if dir, name, err := c.resolve(path); err == nil && name != "" {
		if r, err := c.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OVersions, Parent: dir, Name: name}}); err == nil {
			// a deletion carries no time: after one, only the clock can tell
			pick, goneAfter := -1, false
			for i, v := range r.Versions {
				switch {
				case v.Gone:
					goneAfter = pick >= 0
				case v.Inode.Type == "f" && v.Inode.Ctime <= t.UnixNano():
					pick, goneAfter = i, false
				}
			}
			if pick >= 0 && !goneAfter && r.Versions[pick].At != "" {
				return r.Versions[pick].At, nil
			}
		}
	}
	return h.clockPoint(c, t)
}

func (h *histFlags) clockPoint(c *mcli, t time.Time) (string, error) {
	var err error
	if c == nil {
		if c, err = hdial(h.metad, h.tc, h.vol, ""); err != nil {
			return "", err
		}
		defer c.nc.Close()
	}
	r, err := c.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OVersions}, AtTime: t.UnixNano()})
	if err != nil {
		return "", err
	}
	return r.Stamp, nil
}

func runRestore(args []string) error {
	fs := flag.NewFlagSet("restore", flag.ExitOnError)
	var h histFlags
	h.bind(fs)
	atArg := fs.String("at", "", "read point: stamp (from sharedfs versions), RFC 3339 time, or age (e.g. 10m)")
	fs.Parse(args)
	if err := h.load(); err != nil {
		return err
	}
	if fs.NArg() != 2 || h.vol == "" || *atArg == "" {
		return fmt.Errorf("usage: sharedfs restore -metad A -vol V -at STAMP|TIME|AGO PATH DEST")
	}
	at, err := h.readPoint(*atArg, fs.Arg(0))
	if err != nil {
		return err
	}
	s, err := hdial(h.metad, h.tc, h.vol, at)
	if err != nil {
		return fmt.Errorf("read point %s: %v", at, err)
	}
	defer s.nc.Close()
	dir, name, err := s.resolve(fs.Arg(0))
	if err != nil {
		return err
	}
	var in *wire2.Inode
	if name == "" {
		r, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetattr, Ino: wire2.RootIno}})
		if err != nil {
			return err
		}
		in = r.Inode
	} else {
		r, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: dir, Name: name}})
		if err != nil {
			return fmt.Errorf("%s as of %s: %v", fs.Arg(0), at, err)
		}
		in = r.Inode
	}
	n := 0
	if err := h.restoreTree(s, in, fs.Arg(1), &n); err != nil {
		return err
	}
	fmt.Printf("restored %s as of %s to %s: %d entries\n", fs.Arg(0), at, fs.Arg(1), n)
	return nil
}

func (h *histFlags) restoreTree(s *mcli, in *wire2.Inode, dst string, n *int) error {
	*n++
	switch in.Type {
	case "l":
		os.Remove(dst)
		return os.Symlink(in.Target, dst)
	case "f":
		// Use exclusive temp file creation (O_CREATE|O_EXCL) so a pre-planted
		// symlink in the destination cannot redirect root writes, and strip SUID/SGID.
		f, err := os.CreateTemp(filepath.Dir(dst), ".sfs-restore-*")
		if err != nil {
			return err
		}
		tmp := f.Name()
		bw := bufio.NewWriterSize(f, 1<<20)
		err = h.copyFile(s, in, bw)
		if err == nil {
			err = bw.Flush()
		}
		if err == nil {
			err = f.Chmod(os.FileMode(in.Mode & 0o1777))
		}
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			err = os.Rename(tmp, dst)
		}
		if err != nil {
			os.Remove(tmp)
			return fmt.Errorf("%s: %v", dst, err)
		}
		mt := time.Unix(0, in.Mtime)
		os.Chtimes(dst, mt, mt)
		return nil
	}
	if fi, err := os.Lstat(dst); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s: refusing to restore directory through symlink", dst)
	}
	if err := os.MkdirAll(dst, os.FileMode(in.Mode&0o1777)|0o700); err != nil {
		return err
	}
	cur := ""
	for {
		r, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: in.Ino, Cursor: cur, Limit: 1000}, Plus: true})
		if err != nil {
			return err
		}
		for i, d := range r.Dirents {
			if strings.HasPrefix(d.Name, wire2.TrashPrefix) {
				continue
			}
			if d.Name == "" || d.Name == "." || d.Name == ".." || strings.ContainsAny(d.Name, "/\x00") {
				return fmt.Errorf("%s: invalid entry name %q", dst, d.Name)
			}
			var cin *wire2.Inode
			if i < len(r.Inodes) && r.Inodes[i].Ino == d.Ino {
				cin = &r.Inodes[i]
			} else {
				lr, err := s.ok(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: in.Ino, Name: d.Name}})
				if err != nil {
					return err
				}
				cin = lr.Inode
			}
			if err := h.restoreTree(s, cin, filepath.Join(dst, d.Name), n); err != nil {
				return err
			}
		}
		if r.Cursor == "" {
			break
		}
		cur = r.Cursor
	}
	if fi, err := os.Lstat(dst); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s: refusing to chmod symlink", dst)
	}
	return os.Chmod(dst, os.FileMode(in.Mode&0o1777))
}
