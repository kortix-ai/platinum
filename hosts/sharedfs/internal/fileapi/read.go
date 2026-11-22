package fileapi

// The read side: a short-lived, read-only wire session per request, as of
// one read point (a time-travel session, HelloAt), so a listing, a stat and
// a read all see the volume exactly as it was at that stamp, whatever the
// live mounts do meanwhile. Nothing here takes a writer slot or a lease.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// errNoVolume: metad has no such volume (nothing was ever written to it).
var errNoVolume = errors.New("no such volume")

// opError is a wire errno from metad.
type opError struct {
	errno  int
	detail string
}

func (e *opError) Error() string { return fmt.Sprintf("errno %d %s", e.errno, e.detail) }

func errnoOf(err error) int {
	var oe *opError
	if errors.As(err, &oe) {
		return oe.errno
	}
	return 0
}

// sess is one synchronous wire session (no pipelining: one request at a time).
type sess struct {
	nc   net.Conn
	br   *bufio.Reader
	id   uint64
	head string
	root wire2.Inode
	org  string // the volume's org (HelloOK): whose store holds its chunks
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// dial opens a read-only session of vol: as of `at` (a stamp) or, with at
// "", live. Never creates the volume.
func (a *API) dial(vol, at string) (*sess, error) { return a.dialOpt(vol, at, false, access.RO) }

// dialOpt is dial with a credential of mode (access.RO or access.RW) and,
// with create (a live session only), a volume metad does not have yet is
// created (empty).
func (a *API) dialOpt(vol, at string, create bool, mode string) (*sess, error) {
	return a.dialWith(vol, at, create, func(cid string) string { return a.mint(cid, vol, mode) })
}

// dialWith is dialOpt with the credential cred signs for the session's
// client id.
func (a *API) dialWith(vol, at string, create bool, cred func(cid string) string) (*sess, error) {
	nc, err := net.DialTimeout("tcp", a.cfg.Metad, 5*time.Second)
	if err != nil {
		return nil, err
	}
	cid := "files-ro-" + randHex(4)
	h := wire2.HelloAt{Hello: wire2.Hello{Volume: vol, ClientID: cid, Epoch: randHex(8), Cred: cred(cid), Create: create && at == ""}, AtStamp: at}
	nc.SetDeadline(time.Now().Add(30 * time.Second))
	if err := wire.WriteFrame(nc, wire2.FHello, h); err != nil {
		nc.Close()
		return nil, err
	}
	br := bufio.NewReaderSize(nc, 256<<10)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil {
		nc.Close()
		return nil, err
	}
	if typ != wire2.FHelloOK {
		nc.Close()
		var em wire.ErrorMsg
		json.Unmarshal(js, &em)
		if strings.Contains(em.Error, errNoVolume.Error()) {
			return nil, errNoVolume
		}
		if em.Error == "" {
			em.Error = string(js)
		}
		return nil, &readPointError{msg: em.Error}
	}
	var ok wire2.HelloOK
	if err := json.Unmarshal(js, &ok); err != nil {
		nc.Close()
		return nil, err
	}
	return &sess{nc: nc, br: br, head: ok.Head, root: ok.Root, org: ok.Org}, nil
}

// readPointError: metad refused the session itself (a bad or collected read
// point, a volume without history).
type readPointError struct{ msg string }

func (e *readPointError) Error() string { return e.msg }

func (s *sess) close() { s.nc.Close() }

func (s *sess) do(r wire2.ReqL) (*wire2.RespL, error) { return s.doT(r, 30*time.Second) }

// doT is do with its own time limit.
func (s *sess) doT(r wire2.ReqL, limit time.Duration) (*wire2.RespL, error) {
	s.id++
	r.ID = s.id
	s.nc.SetDeadline(time.Now().Add(limit))
	if err := wire.WriteFrame(s.nc, wire2.FReq, r); err != nil {
		return nil, err
	}
	for {
		typ, js, pl, err := wire.ReadFrame(s.br)
		if err != nil {
			return nil, err
		}
		if typ != wire2.FResp {
			continue
		}
		var resp wire2.RespL
		if err := json.Unmarshal(js, &resp); err != nil {
			return nil, err
		}
		if resp.ID != r.ID {
			continue
		}
		if resp.DataLen > 0 && len(pl) >= resp.DataLen {
			resp.Data = pl[:resp.DataLen]
		}
		if resp.Errno != 0 {
			return &resp, &opError{errno: resp.Errno, detail: resp.Detail}
		}
		return &resp, nil
	}
}

// split turns "/a/b" into ["a", "b"]; "" and "/" are the root (nil).
func split(p string) ([]string, error) {
	var out []string
	for _, n := range strings.Split(p, "/") {
		if n == "" {
			continue
		}
		if n == "." || n == ".." || strings.ContainsRune(n, 0) || len(n) > 255 {
			return nil, aerr(400, "bad_request", "the path is not a valid volume path")
		}
		out = append(out, n)
	}
	if len(strings.Join(out, "/"))+1 > 4096 {
		return nil, aerr(400, "bad_request", "the path is too long")
	}
	return out, nil
}

// hidden: names the API never shows (the client's trash, in-flight writes).
func hidden(name string) bool {
	return strings.HasPrefix(name, wire2.TrashPrefix) || strings.HasPrefix(name, tmpPrefix)
}

func (s *sess) lookup(parent uint64, name string) (*wire2.Inode, error) {
	r, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: parent, Name: name}})
	if err != nil {
		return nil, err
	}
	return r.Inode, nil
}

// resolve: the inode at parts (the root for none).
func (s *sess) resolve(parts []string) (*wire2.Inode, error) {
	cur := s.root
	if cur.Ino == 0 {
		cur.Ino, cur.Type = wire2.RootIno, "d"
	}
	in := &cur
	for _, n := range parts {
		if in.Type != "d" {
			return nil, &opError{errno: wire2.ENOTDIR}
		}
		if hidden(n) {
			return nil, &opError{errno: wire2.ENOENT}
		}
		next, err := s.lookup(in.Ino, n)
		if err != nil {
			return nil, err
		}
		in = next
	}
	return in, nil
}

// readdir: one page of a dir with each entry's inode (cursor "" = first).
func (s *sess) readdir(ino uint64, cursor string, limit int) ([]wire2.Dirent, []*wire2.Inode, string, error) {
	r, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: ino, Cursor: cursor, Limit: limit}, Plus: true})
	if err != nil {
		return nil, nil, "", err
	}
	ins := make([]*wire2.Inode, len(r.Dirents))
	for i, d := range r.Dirents {
		if i < len(r.Inodes) && r.Inodes[i].Ino == d.Ino {
			ins[i] = &r.Inodes[i]
		} else if !hidden(d.Name) {
			in, err := s.lookup(ino, d.Name)
			if err != nil {
				if errnoOf(err) == wire2.ENOENT {
					continue
				}
				return nil, nil, "", err
			}
			ins[i] = in
		}
	}
	return r.Dirents, ins, r.Cursor, nil
}

// Entry is one file, dir or symlink as the API shows it.
type Entry struct {
	Path   string `json:"path"`
	Type   string `json:"type"` // file | dir | symlink
	Size   int64  `json:"size"`
	Mtime  int64  `json:"mtime"` // unix ms
	Mode   uint32 `json:"mode"`
	Ino    uint64 `json:"ino"`
	Ver    uint64 `json:"ver"`
	Target string `json:"symlink_target,omitempty"`
	// Fp: the content fingerprint, "<ino>.<ver>". Any publish or truncate
	// moves ver, and a replace (rename over, re-create) moves ino, so an
	// equal fingerprint is the same bytes.
	Fp string `json:"fp"`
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

func entryOf(path string, in *wire2.Inode) Entry {
	e := Entry{Path: path, Type: typeName(in.Type), Size: in.Size, Mtime: in.Mtime / 1e6, Mode: in.Mode, Ino: in.Ino, Ver: in.Ver, Target: in.Target,
		Fp: fmt.Sprintf("%d.%d", in.Ino, in.Ver)}
	if e.Type == "dir" {
		e.Size = 0
	}
	return e
}

func joinPath(parts []string) string { return "/" + strings.Join(parts, "/") }

// walk lists everything under dir (depth first, parents before children),
// refusing past max entries.
func (s *sess) walk(dir *wire2.Inode, prefix string, max int, out *[]Entry) error {
	cur := ""
	for {
		ds, ins, next, err := s.readdir(dir.Ino, cur, 1000)
		if err != nil {
			return err
		}
		for i, d := range ds {
			if hidden(d.Name) || ins[i] == nil {
				continue
			}
			p := prefix + "/" + d.Name
			*out = append(*out, entryOf(p, ins[i]))
			if len(*out) > max {
				return aerr(413, "too_many_entries", fmt.Sprintf("more than %d entries under the path", max))
			}
			if ins[i].Type == "d" {
				if err := s.walk(ins[i], p, max, out); err != nil {
					return err
				}
			}
		}
		if next == "" {
			return nil
		}
		cur = next
	}
}

// chunkList: the chunk names of a file version (as of the session's point).
func (s *sess) chunkList(in *wire2.Inode) ([]string, error) {
	var shas []string
	if in.NChunks == 1 && in.C1 != "" {
		return []string{in.C1}, nil
	}
	for len(shas) < in.NChunks {
		r, err := s.do(wire2.ReqL{Req: wire2.Req{Op: wire2.OGetChunks, Ino: in.Ino, Ver: in.Ver, From: len(shas), Limit: 4096}})
		if err != nil {
			return nil, err
		}
		if len(r.Chunks) == 0 {
			return nil, fmt.Errorf("ino %d ver %d: short chunk list", in.Ino, in.Ver)
		}
		shas = append(shas, r.Chunks...)
	}
	return shas, nil
}

// copyRange writes bytes [off, off+n) of the file version in to w.
func (a *API) copyRange(ctx context.Context, s *sess, in *wire2.Inode, off, n int64, w io.Writer) error {
	if off >= in.Size || n <= 0 {
		return nil
	}
	if off+n > in.Size {
		n = in.Size - off
	}
	if in.NChunks == 0 {
		if int64(len(in.Inline)) < off+n {
			// an inline version shorter than its size reads as zeros past its end
			b := make([]byte, n)
			if off < int64(len(in.Inline)) {
				copy(b, in.Inline[off:])
			}
			_, err := w.Write(b)
			return err
		}
		_, err := w.Write(in.Inline[off : off+n])
		return err
	}
	shas, err := s.chunkList(in)
	if err != nil {
		return err
	}
	cs := int64(wire2.ChunkSize)
	end := off + n
	for pos := off; pos < end; {
		i := pos / cs
		cstart := i * cs
		cend := min(cstart+cs, in.Size)
		var b []byte
		if int(i) < len(shas) && shas[i] != "" {
			if b, err = a.getChunk(ctx, s.org, shas[i]); err != nil {
				return err
			}
		}
		// the chunk's part of [pos, min(cend, end)); bytes past a short
		// chunk's end (or a hole) read as zeros
		from, to := pos-cstart, min(cend, end)-cstart
		piece := make([]byte, to-from)
		if from < int64(len(b)) {
			copy(piece, b[from:min(to, int64(len(b)))])
		}
		if _, err := w.Write(piece); err != nil {
			return err
		}
		pos = cstart + to
	}
	return nil
}

func (a *API) getChunk(ctx context.Context, org, sha string) ([]byte, error) {
	q := ""
	if org != "" {
		q = "?o=" + url.QueryEscape(org)
	}
	var last error
	for try := 0; try < 4; try++ {
		req, _ := http.NewRequestWithContext(ctx, "GET", a.httpBase+"/chunk/"+sha+q, nil)
		resp, err := a.hc.Do(req)
		if err == nil {
			b, rerr := io.ReadAll(io.LimitReader(resp.Body, dedupe.MaxStored+1))
			resp.Body.Close()
			if rerr == nil && resp.StatusCode == 200 {
				return dedupe.Verify(sha, b)
			}
			err = fmt.Errorf("chunk %.12s: HTTP %d %v", sha, resp.StatusCode, rerr)
		}
		last = err
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		time.Sleep(time.Duration(try+1) * 200 * time.Millisecond)
	}
	return nil, last
}
