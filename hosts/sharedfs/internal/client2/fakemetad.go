package client2

// fakemetad: a small in-memory metad implementing wire2 (for tests and for
// running mounts before the FDB-backed metad exists). Not durable.

import (
	"bufio"
	"encoding/json"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Fake struct {
	mu     sync.Mutex
	vols   map[string]*fvol
	chunks map[string][]byte
	Ops    net.Listener
	HTTP   net.Listener
	// PutDelay (ns, tests): each chunk PUT waits this long first
	PutDelay atomic.Int64
	// tests: each chunk GET sleeps GetDelay first and is counted per sha
	GetDelay atomic.Int64 // ns
	getsMu   sync.Mutex
	gets     map[string]int
}

// Gets: chunk GETs served for sha so far.
func (f *Fake) Gets(sha string) int {
	f.getsMu.Lock()
	defer f.getsMu.Unlock()
	return f.gets[sha]
}

type fvol struct {
	name   string
	inodes map[uint64]*wire2.Inode
	dirs   map[uint64]map[string]wire2.Dirent
	parent map[uint64]uint64 // dir → parent dir
	chunks map[[2]uint64][]string
	writer map[uint64]string
	ialloc uint64
	seq    uint64
	subs   map[*fsub]bool
	done   map[string]*wire2.Resp
}

type fsub struct {
	mu   sync.Mutex
	cond *sync.Cond
	q    []wire2.Event
	dead bool
}

func stampOf(seq uint64) string { return fmt.Sprintf("%020x", seq) }

// RunFake starts a fake metad on the given addrs ("127.0.0.1:0" for tests).
func RunFake(opsAddr, httpAddr string) (*Fake, error) {
	f := &Fake{vols: map[string]*fvol{}, chunks: map[string][]byte{}}
	var err error
	if f.Ops, err = net.Listen("tcp", opsAddr); err != nil {
		return nil, err
	}
	if f.HTTP, err = net.Listen("tcp", httpAddr); err != nil {
		return nil, err
	}
	go f.acceptLoop()
	go http.Serve(f.HTTP, http.HandlerFunc(f.serveHTTP))
	return f, nil
}

func (f *Fake) Close() { f.Ops.Close(); f.HTTP.Close() }

func (f *Fake) serveHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.URL.Path == "/chunks/missing" && r.Method == "POST":
		var in []string
		json.NewDecoder(r.Body).Decode(&in)
		out := []string{}
		f.mu.Lock()
		for _, s := range in {
			if _, ok := f.chunks[s]; !ok {
				out = append(out, s)
			}
		}
		f.mu.Unlock()
		json.NewEncoder(w).Encode(out)
	case strings.HasPrefix(r.URL.Path, "/chunk/"):
		sha := strings.TrimPrefix(r.URL.Path, "/chunk/")
		switch r.Method {
		case "PUT":
			if d := f.PutDelay.Load(); d > 0 {
				time.Sleep(time.Duration(d)) // tests: a slow chunk store
			}
			b, _ := io.ReadAll(r.Body)
			if _, err := dedupe.Verify(sha, b); err != nil {
				http.Error(w, "hash mismatch", 400)
				return
			}
			f.mu.Lock()
			f.chunks[sha] = b
			f.mu.Unlock()
		case "GET", "HEAD":
			if r.Method == "GET" {
				f.getsMu.Lock()
				if f.gets == nil {
					f.gets = map[string]int{}
				}
				f.gets[sha]++
				f.getsMu.Unlock()
				if d := f.GetDelay.Load(); d > 0 {
					time.Sleep(time.Duration(d))
				}
			}
			f.mu.Lock()
			b, ok := f.chunks[sha]
			f.mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Write(b)
		}
	default:
		http.NotFound(w, r)
	}
}

func (f *Fake) acceptLoop() {
	for {
		nc, err := f.Ops.Accept()
		if err != nil {
			return
		}
		go f.serveConn(nc)
	}
}

func (f *Fake) vol(name string) *fvol {
	v := f.vols[name]
	if v == nil {
		now := time.Now().UnixNano()
		v = &fvol{name: name, inodes: map[uint64]*wire2.Inode{}, dirs: map[uint64]map[string]wire2.Dirent{},
			parent: map[uint64]uint64{}, chunks: map[[2]uint64][]string{}, writer: map[uint64]string{},
			ialloc: 1 << 20, subs: map[*fsub]bool{}, done: map[string]*wire2.Resp{}}
		v.inodes[1] = &wire2.Inode{Ino: 1, Type: "d", Mode: 0o777, Nlink: 2, Mtime: now, Ctime: now}
		v.dirs[1] = map[string]wire2.Dirent{}
		f.vols[name] = v
	}
	return v
}

func (f *Fake) serveConn(nc net.Conn) {
	defer nc.Close()
	br := bufio.NewReader(nc)
	var wmu sync.Mutex
	bw := bufio.NewWriter(nc)
	send := func(typ byte, v any, pl ...[]byte) error {
		wmu.Lock()
		defer wmu.Unlock()
		if err := wire.WriteFrame(bw, typ, v, pl...); err != nil {
			return err
		}
		return bw.Flush()
	}
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHello {
		return
	}
	var h wire2.Hello
	json.Unmarshal(js, &h)
	f.mu.Lock()
	v := f.vol(h.Volume)
	root := *v.inodes[1]
	head := stampOf(v.seq)
	var sub *fsub
	if h.Subscribe {
		sub = &fsub{}
		sub.cond = sync.NewCond(&sub.mu)
		v.subs[sub] = true
	}
	f.mu.Unlock()
	if err := send(wire2.FHelloOK, wire2.HelloOK{Head: head, Root: root}); err != nil {
		return
	}
	if sub != nil {
		defer func() {
			f.mu.Lock()
			delete(v.subs, sub)
			f.mu.Unlock()
			sub.mu.Lock()
			sub.dead = true
			sub.cond.Signal()
			sub.mu.Unlock()
		}()
		go func() {
			for {
				sub.mu.Lock()
				for len(sub.q) == 0 && !sub.dead {
					sub.cond.Wait()
				}
				if sub.dead {
					sub.mu.Unlock()
					return
				}
				q := sub.q
				sub.q = nil
				sub.mu.Unlock()
				if send(wire2.FEvents, wire2.Events{Events: q, Head: q[len(q)-1].Stamp}) != nil {
					return
				}
			}
		}()
	}
	for {
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil {
			return
		}
		if typ != wire2.FReq {
			continue
		}
		var req wire2.Req
		if json.Unmarshal(js, &req) != nil {
			continue
		}
		if req.DataLen > 0 && req.DataLen <= len(pl) {
			req.Data = pl[:req.DataLen]
		}
		if req.Op == wire2.OPing {
			// as metad answers it: at once, no transaction (lease.go doL)
			if send(wire2.FResp, &wire2.Resp{ID: req.ID}) != nil {
				return
			}
			continue
		}
		f.mu.Lock()
		key := fmt.Sprintf("%s/%s/%d", h.ClientID, h.Epoch, req.ID)
		resp := v.done[key]
		if resp == nil {
			resp = f.do(v, &h, &req)
			resp.ID = req.ID
			v.done[key] = resp
		}
		f.mu.Unlock()
		if resp.Inode != nil && len(resp.Inode.Inline) > 0 {
			// inline travels in the json record as well; nothing extra
		}
		if send(wire2.FResp, resp) != nil {
			return
		}
	}
}

func (f *Fake) emit(v *fvol, h *wire2.Hello, req *wire2.Req, e wire2.Event) string {
	v.seq++
	e.Stamp = stampOf(v.seq)
	e.By, e.Epoch, e.WallNs = h.ClientID, h.Epoch, req.WallNs
	for s := range v.subs {
		s.mu.Lock()
		s.q = append(s.q, e)
		s.cond.Signal()
		s.mu.Unlock()
	}
	return e.Stamp
}

func ecopy(in *wire2.Inode) *wire2.Inode {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func errResp(e int, d string) *wire2.Resp { return &wire2.Resp{Errno: e, Detail: d} }

func (f *Fake) do(v *fvol, h *wire2.Hello, r *wire2.Req) *wire2.Resp {
	now := time.Now().UnixNano()
	newNode := func(ino uint64, typ string) *wire2.Inode {
		return &wire2.Inode{Ino: ino, Type: typ, Mode: r.Mode, Uid: r.Uid, Gid: r.Gid, Nlink: 1, Mtime: now, Ctime: now, Ver: 1}
	}
	dirOf := func(p uint64) (map[string]wire2.Dirent, *wire2.Resp) {
		d, ok := v.dirs[p]
		if !ok {
			if _, ok := v.inodes[p]; ok {
				return nil, errResp(wire2.ENOTDIR, "")
			}
			return nil, errResp(wire2.ENOENT, "parent")
		}
		return d, nil
	}
	addEnt := func(kind string, in *wire2.Inode) *wire2.Resp {
		d, er := dirOf(r.Parent)
		if er != nil {
			return er
		}
		if _, ok := d[r.Name]; ok {
			return errResp(wire2.EEXIST, "")
		}
		if r.NewIno == 0 || v.inodes[r.NewIno] != nil {
			return errResp(wire2.EINVAL, "bad NewIno")
		}
		v.inodes[in.Ino] = in
		d[r.Name] = wire2.Dirent{Name: r.Name, Ino: in.Ino, Type: in.Type}
		if in.Type == "d" {
			v.dirs[in.Ino] = map[string]wire2.Dirent{}
			v.parent[in.Ino] = r.Parent
			in.Nlink = 2
		}
		st := f.emit(v, h, r, wire2.Event{Kind: kind, Parent: r.Parent, Name: r.Name, Ino: in.Ino, Inode: ecopy(in)})
		return &wire2.Resp{Inode: ecopy(in), Stamp: st}
	}
	switch r.Op {
	case wire2.OLookup:
		d, er := dirOf(r.Parent)
		if er != nil {
			return er
		}
		e, ok := d[r.Name]
		if !ok {
			return errResp(wire2.ENOENT, "")
		}
		return &wire2.Resp{Inode: ecopy(v.inodes[e.Ino])}
	case wire2.OGetattr:
		in := v.inodes[r.Ino]
		if in == nil {
			return errResp(wire2.ENOENT, "")
		}
		return &wire2.Resp{Inode: ecopy(in)}
	case wire2.OReaddir:
		d, er := dirOf(r.Ino)
		if er != nil {
			return er
		}
		names := make([]string, 0, len(d))
		for n := range d {
			if n > r.Cursor {
				names = append(names, n)
			}
		}
		sort.Strings(names)
		lim := r.Limit
		if lim <= 0 {
			lim = 1000
		}
		resp := &wire2.Resp{}
		if len(names) > lim {
			names = names[:lim]
			resp.Cursor = names[lim-1]
		}
		for _, n := range names {
			resp.Dirents = append(resp.Dirents, d[n])
		}
		return resp
	case wire2.OCreate:
		if d, er := dirOf(r.Parent); er == nil {
			if e, ok := d[r.Name]; ok {
				if r.Excl {
					return errResp(wire2.EEXIST, "")
				}
				in := v.inodes[e.Ino]
				if in.Type == "d" {
					return errResp(wire2.EISDIR, "")
				}
				return &wire2.Resp{Inode: ecopy(in), Existed: true}
			}
		}
		return addEnt(wire2.EvCreate, newNode(r.NewIno, "f"))
	case wire2.OMkdir:
		return addEnt(wire2.EvMkdir, newNode(r.NewIno, "d"))
	case wire2.OSymlink:
		in := newNode(r.NewIno, "l")
		in.Target, in.Mode, in.Size = r.Target, 0o777, int64(len(r.Target))
		return addEnt(wire2.EvSymlink, in)
	case wire2.OLink:
		in := v.inodes[r.Ino]
		if in == nil {
			return errResp(wire2.ENOENT, "")
		}
		if in.Type == "d" {
			return errResp(wire2.EINVAL, "link dir")
		}
		d, er := dirOf(r.Parent)
		if er != nil {
			return er
		}
		if _, ok := d[r.Name]; ok {
			return errResp(wire2.EEXIST, "")
		}
		in.Nlink++
		in.Ctime = now
		d[r.Name] = wire2.Dirent{Name: r.Name, Ino: in.Ino, Type: in.Type}
		st := f.emit(v, h, r, wire2.Event{Kind: wire2.EvLink, Parent: r.Parent, Name: r.Name, Ino: in.Ino, Inode: ecopy(in)})
		return &wire2.Resp{Inode: ecopy(in), Stamp: st}
	case wire2.OUnlink, wire2.ORmdir:
		d, er := dirOf(r.Parent)
		if er != nil {
			return er
		}
		e, ok := d[r.Name]
		if !ok {
			return errResp(wire2.ENOENT, "")
		}
		in := v.inodes[e.Ino]
		if r.Op == wire2.OUnlink && in.Type == "d" {
			return errResp(wire2.EISDIR, "")
		}
		if r.Op == wire2.ORmdir {
			if in.Type != "d" {
				return errResp(wire2.ENOTDIR, "")
			}
			if len(v.dirs[in.Ino]) > 0 {
				return errResp(wire2.ENOTEMPTY, "")
			}
			delete(v.dirs, in.Ino)
			delete(v.parent, in.Ino)
		}
		delete(d, r.Name)
		var left *wire2.Inode
		if in.Nlink > 1 && in.Type != "d" {
			in.Nlink--
			left = ecopy(in)
		} else {
			delete(v.inodes, in.Ino)
		}
		kind := wire2.EvUnlink
		if r.Op == wire2.ORmdir {
			kind = wire2.EvRmdir
		}
		st := f.emit(v, h, r, wire2.Event{Kind: kind, Parent: r.Parent, Name: r.Name, Ino: e.Ino, Inode: left})
		return &wire2.Resp{Stamp: st}
	case wire2.ORename:
		d1, er := dirOf(r.Parent)
		if er != nil {
			return er
		}
		d2, er := dirOf(r.Parent2)
		if er != nil {
			return er
		}
		e1, ok := d1[r.Name]
		if !ok {
			return errResp(wire2.ENOENT, "")
		}
		src := v.inodes[e1.Ino]
		if src.Type == "d" {
			for p := r.Parent2; p != 0; p = v.parent[p] {
				if p == src.Ino {
					return errResp(wire2.EINVAL, "into own subtree")
				}
				if p == 1 {
					break
				}
			}
		}
		e2, exists := d2[r.Name2]
		if exists && e2.Ino == e1.Ino {
			return &wire2.Resp{Inode: ecopy(src)}
		}
		resp := &wire2.Resp{Inode: ecopy(src)}
		if r.Flags&2 != 0 {
			if !exists {
				return errResp(wire2.ENOENT, "exchange target")
			}
			dst := v.inodes[e2.Ino]
			e1.Name, e2.Name = r.Name2, r.Name
			d2[r.Name2], d1[r.Name] = e1, e2
			if src.Type == "d" {
				v.parent[src.Ino] = r.Parent2
			}
			if dst.Type == "d" {
				v.parent[dst.Ino] = r.Parent
			}
			resp.Inode2 = ecopy(dst)
		} else {
			if exists {
				if r.Flags&1 != 0 {
					return errResp(wire2.EEXIST, "")
				}
				dst := v.inodes[e2.Ino]
				switch {
				case dst.Type == "d" && src.Type != "d":
					return errResp(wire2.EISDIR, "")
				case dst.Type != "d" && src.Type == "d":
					return errResp(wire2.ENOTDIR, "")
				case dst.Type == "d" && len(v.dirs[dst.Ino]) > 0:
					return errResp(wire2.ENOTEMPTY, "")
				}
				if dst.Type == "d" {
					delete(v.dirs, dst.Ino)
					delete(v.inodes, dst.Ino)
				} else if dst.Nlink > 1 {
					dst.Nlink--
				} else {
					delete(v.inodes, dst.Ino)
				}
				resp.Inode2 = ecopy(dst)
			}
			delete(d1, r.Name)
			e1.Name = r.Name2
			d2[r.Name2] = e1
			if src.Type == "d" {
				v.parent[src.Ino] = r.Parent2
			}
		}
		src.Ctime = now
		ev := wire2.Event{Kind: wire2.EvRename, Parent: r.Parent, Name: r.Name, Parent2: r.Parent2, Name2: r.Name2, Ino: src.Ino, Flags: r.Flags, Inode: ecopy(src)}
		if resp.Inode2 != nil {
			ev.Ino2 = resp.Inode2.Ino
		}
		resp.Stamp = f.emit(v, h, r, ev)
		return resp
	case wire2.OSetattr:
		in := v.inodes[r.Ino]
		if in == nil {
			return errResp(wire2.ENOENT, "")
		}
		if r.Set&wire2.SetMode != 0 {
			in.Mode = r.Mode
		}
		if r.Set&wire2.SetUid != 0 {
			in.Uid = r.Uid
		}
		if r.Set&wire2.SetGid != 0 {
			in.Gid = r.Gid
		}
		if r.Set&wire2.SetMtime != 0 {
			in.Mtime = r.Mtime
		}
		if r.Set&wire2.SetSize != 0 {
			in.Ver++
			in.Size = r.Size
			old := v.chunks[[2]uint64{in.Ino, in.Ver - 1}]
			n := nchunks(r.Size, cs)
			if in.NChunks > 0 && n <= len(old) {
				v.chunks[[2]uint64{in.Ino, in.Ver}] = old[:n]
				in.NChunks = n
			} else if int64(len(in.Inline)) >= r.Size {
				in.Inline = in.Inline[:r.Size]
			}
		}
		in.Ctime = now
		st := f.emit(v, h, r, wire2.Event{Kind: wire2.EvAttr, Ino: in.Ino, Inode: ecopy(in)})
		return &wire2.Resp{Inode: ecopy(in), Stamp: st}
	case wire2.OPublish:
		in := v.inodes[r.Ino]
		if in == nil {
			return errResp(wire2.ENOENT, "")
		}
		if in.Type != "f" {
			return errResp(wire2.EISDIR, "")
		}
		if r.BaseVer != 0 && r.BaseVer != in.Ver {
			return errResp(wire2.ESTALE, fmt.Sprintf("base %d cur %d", r.BaseVer, in.Ver))
		}
		if r.Merge {
			// as a metad without merge publishes answers: the client
			// falls back to classic publishes
			return errResp(wire2.EINVAL, "merge publish")
		}
		if r.BaseRoot != "" {
			// patch: compare-and-swap on the current list's root
			cur := v.chunks[[2]uint64{in.Ino, in.Ver}]
			hs, err := parseShas(cur)
			if in.NChunks == 0 || err != nil || clist.Root(hs).String() != r.BaseRoot {
				return &wire2.Resp{Errno: wire2.ESTALE, Detail: "patch base moved", Inode: ecopy(in)}
			}
			n := nchunks(r.Size, cs)
			full := make([]string, n)
			copy(full, cur)
			for _, p := range r.Patch {
				if p.I < 0 || p.I >= n {
					return errResp(wire2.EINVAL, "patch index")
				}
				full[p.I] = p.S
			}
			r.Chunks = full
		}
		for _, s := range r.Chunks {
			if _, ok := f.chunks[s]; !ok && s != "" {
				return errResp(wire2.EIO, "missing chunk "+s)
			}
		}
		prev := in.Ver
		in.Ver++
		in.Size, in.Mtime, in.Ctime = r.Size, r.Mtime, now
		in.NChunks = len(r.Chunks)
		in.Inline, in.LR = nil, ""
		if hs, err := parseShas(r.Chunks); err == nil && len(hs) > 0 {
			in.LR = clist.Root(hs).String()
		}
		if len(r.Chunks) == 0 {
			in.Inline = append([]byte(nil), r.Data...)
		} else {
			v.chunks[[2]uint64{in.Ino, in.Ver}] = append([]string(nil), r.Chunks...)
		}
		ow := ""
		if w := v.writer[in.Ino]; w != "" && w != h.ClientID {
			ow = w
		}
		v.writer[in.Ino] = h.ClientID
		st := f.emit(v, h, r, wire2.Event{Kind: wire2.EvPublish, Ino: in.Ino, Inode: ecopy(in), Prev: prev, Overwrote: ow})
		return &wire2.Resp{Inode: ecopy(in), Stamp: st}
	case wire2.OGetChunks:
		list := v.chunks[[2]uint64{r.Ino, r.Ver}]
		if list == nil {
			return errResp(wire2.ENOENT, "no such version")
		}
		if r.Leaves {
			hs, _ := parseShas(list)
			var out []string
			for _, h := range clist.LeafNames(hs) {
				out = append(out, h.String())
			}
			return &wire2.Resp{Chunks: out}
		}
		from := r.From
		if from > len(list) {
			from = len(list)
		}
		to := len(list)
		if r.Limit > 0 && from+r.Limit < to {
			to = from + r.Limit
		}
		return &wire2.Resp{Chunks: list[from:to]}
	case wire2.OAllocInos:
		first := v.ialloc
		v.ialloc += wire2.InoRange
		return &wire2.Resp{First: first}
	case wire2.OStatfs:
		var files, bytes int64
		for _, in := range v.inodes {
			files++
			bytes += in.Size
		}
		return &wire2.Resp{Statfs: &wire2.Statfs{Files: files, Bytes: bytes}}
	}
	return errResp(wire2.EINVAL, "unknown op "+r.Op)
}
