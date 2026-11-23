package checker

import (
	"encoding/hex"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Model is the sequential specification of metad's namespace semantics
// (same errno precedence as metad/ops.go). Eval computes the response an op
// gets at the current state and, if it mutates, a function applying it.

type MInode struct {
	Ino    uint64
	Type   string
	Mode   uint32
	Nlink  uint32
	Ver    uint64
	Size   int64
	Inline string
	Chunks []string
	Target string
}

type dkey struct {
	p    uint64
	name string
}

type Model struct {
	ino  map[uint64]*MInode
	dent map[dkey]uint64
	kids map[uint64]map[string]bool
	pa   map[uint64]uint64
}

func NewModel() *Model {
	m := &Model{ino: map[uint64]*MInode{}, dent: map[dkey]uint64{}, kids: map[uint64]map[string]bool{}, pa: map[uint64]uint64{}}
	m.ino[wire2.RootIno] = &MInode{Ino: wire2.RootIno, Type: "d", Mode: 0o755, Nlink: 2}
	m.kids[wire2.RootIno] = map[string]bool{}
	return m
}

// Expect is the comparable part of a response.
type Expect struct {
	Errno   int
	Inode   *MInode
	Inode2  uint64 // rename: replaced/exchanged ino
	Existed bool
	Names   []string // readdir
	Off     int64    // append: the offset its bytes land at
}

func errE(e int) Expect { return Expect{Errno: e} }

func cp(in *MInode) *MInode {
	if in == nil {
		return nil
	}
	c := *in
	c.Chunks = append([]string(nil), in.Chunks...)
	return &c
}

func (m *Model) dentIno(p uint64, n string) (uint64, bool) {
	i, ok := m.dent[dkey{p, n}]
	return i, ok
}

func (m *Model) dirCheck(p uint64) int {
	in := m.ino[p]
	if in == nil {
		return wire2.ENOENT
	}
	if in.Type != "d" {
		return wire2.ENOTDIR
	}
	return 0
}

func validName(n string) bool {
	return n != "" && n != "." && n != ".." && len(n) <= 255 && !strings.ContainsAny(n, "/\x00")
}

func nchunks(size int64) int { return int((size + wire2.ChunkSize - 1) / wire2.ChunkSize) }

func (m *Model) setDent(p uint64, n string, ino uint64) {
	m.dent[dkey{p, n}] = ino
	if m.kids[p] == nil {
		m.kids[p] = map[string]bool{}
	}
	m.kids[p][n] = true
}

func (m *Model) delDent(p uint64, n string) {
	delete(m.dent, dkey{p, n})
	delete(m.kids[p], n)
}

func (m *Model) reap(ino uint64) {
	delete(m.ino, ino)
	delete(m.pa, ino)
	delete(m.kids, ino)
}

func (m *Model) isAncestor(anc, dir uint64) bool {
	for d, n := dir, 0; d != 0 && n < 4096; n++ {
		if d == anc {
			return true
		}
		if d == wire2.RootIno {
			return false
		}
		d = m.pa[d]
	}
	return false
}

func (m *Model) repoint(ino, oldP, newP uint64) {
	if p := m.pa[ino]; p == oldP || p == 0 {
		m.pa[ino] = newP
	}
}

// Eval returns the expected response of r at the current state, and the
// mutation to apply if it commits. newIno: the inode number metad chose for
// a create (taken from the actual response).
func (m *Model) Eval(r *wire2.Req, newIno uint64) (Expect, func()) {
	switch r.Op {
	case wire2.OLookup:
		ino, ok := m.dentIno(r.Parent, r.Name)
		if !ok {
			return errE(wire2.ENOENT), nil
		}
		in := m.ino[ino]
		if in == nil {
			return errE(wire2.EIO), nil
		}
		return Expect{Inode: cp(in)}, nil
	case wire2.OGetattr:
		in := m.ino[r.Ino]
		if in == nil {
			return errE(wire2.ENOENT), nil
		}
		return Expect{Inode: cp(in)}, nil
	case wire2.OReaddir:
		if e := m.dirCheck(r.Ino); e != 0 {
			return errE(e), nil
		}
		var ns []string
		for n := range m.kids[r.Ino] {
			ns = append(ns, n)
		}
		sort.Strings(ns)
		return Expect{Names: ns}, nil
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink:
		if !validName(r.Name) {
			return errE(wire2.EINVAL), nil
		}
		if e := m.dirCheck(r.Parent); e != 0 {
			return errE(e), nil
		}
		if ino, ok := m.dentIno(r.Parent, r.Name); ok {
			if r.Op == wire2.OCreate && !r.Excl {
				in := m.ino[ino]
				if in == nil {
					return errE(wire2.EIO), nil
				}
				if in.Type == "d" {
					return errE(wire2.EISDIR), nil
				}
				return Expect{Inode: cp(in), Existed: true}, nil
			}
			return errE(wire2.EEXIST), nil
		}
		in := &MInode{Ino: newIno, Mode: r.Mode & 0o7777, Nlink: 1}
		switch r.Op {
		case wire2.OCreate:
			in.Type, in.Ver = "f", 1
			if in.Mode == 0 {
				in.Mode = 0o644
			}
			if len(r.Data) > 0 {
				if int64(len(r.Data)) != r.Size || r.Size > wire2.InlineMax {
					return errE(wire2.EINVAL), nil
				}
				in.Ver, in.Size, in.Inline = 2, r.Size, string(r.Data)
			}
		case wire2.OMkdir:
			in.Type, in.Nlink = "d", 2
			if in.Mode == 0 {
				in.Mode = 0o755
			}
		case wire2.OSymlink:
			in.Type, in.Target, in.Size, in.Mode = "l", r.Target, int64(len(r.Target)), 0o777
		}
		p, n := r.Parent, r.Name
		return Expect{Inode: cp(in)}, func() {
			m.ino[in.Ino] = in
			m.setDent(p, n, in.Ino)
			m.pa[in.Ino] = p
			if in.Type == "d" {
				m.kids[in.Ino] = map[string]bool{}
			}
		}
	case wire2.OLink:
		if !validName(r.Name) {
			return errE(wire2.EINVAL), nil
		}
		if e := m.dirCheck(r.Parent); e != 0 {
			return errE(e), nil
		}
		in := m.ino[r.Ino]
		if in == nil {
			return errE(wire2.ENOENT), nil
		}
		if in.Type == "d" {
			return errE(1), nil
		}
		if _, ok := m.dentIno(r.Parent, r.Name); ok {
			return errE(wire2.EEXIST), nil
		}
		after := cp(in)
		after.Nlink++
		p, n := r.Parent, r.Name
		return Expect{Inode: after}, func() { in.Nlink++; m.setDent(p, n, in.Ino) }
	case wire2.OUnlink:
		ino, ok := m.dentIno(r.Parent, r.Name)
		if !ok {
			return errE(wire2.ENOENT), nil
		}
		in := m.ino[ino]
		if in == nil {
			return errE(wire2.EIO), nil
		}
		if in.Type == "d" {
			return errE(wire2.EISDIR), nil
		}
		p, n := r.Parent, r.Name
		if in.Nlink > 1 {
			after := cp(in)
			after.Nlink--
			return Expect{Inode: after}, func() { in.Nlink--; m.delDent(p, n) }
		}
		return Expect{}, func() { m.delDent(p, n); m.reap(ino) }
	case wire2.ORmdir:
		ino, ok := m.dentIno(r.Parent, r.Name)
		if !ok {
			return errE(wire2.ENOENT), nil
		}
		in := m.ino[ino]
		if in == nil || in.Type != "d" {
			return errE(wire2.ENOTDIR), nil
		}
		if len(m.kids[ino]) > 0 {
			return errE(wire2.ENOTEMPTY), nil
		}
		p, n := r.Parent, r.Name
		return Expect{}, func() { m.delDent(p, n); m.reap(ino) }
	case wire2.ORename:
		return m.rename(r)
	case wire2.OPublish:
		in := m.ino[r.Ino]
		if in == nil {
			return errE(wire2.ENOENT), nil
		}
		if in.Type != "f" {
			return errE(wire2.EISDIR), nil
		}
		if r.BaseVer != 0 && r.BaseVer != in.Ver {
			// the answer carries the current inode (metad hotfile.go)
			return Expect{Errno: wire2.ESTALE, Inode: cp(in)}, nil
		}
		if r.Size < 0 {
			return errE(wire2.EINVAL), nil
		}
		after := cp(in)
		after.Ver++
		after.Size = r.Size
		if r.BaseRoot != "" {
			// patch publish: compare-and-swap on the current list's root
			// (metad ops.go publish), then the current list cut or
			// extended to Size with the patch applied
			if r.Size <= 0 || len(r.Chunks) > 0 || len(r.Data) > 0 {
				return errE(wire2.EINVAL), nil
			}
			if root, ok := modelRoot(in); !ok || root != r.BaseRoot {
				return Expect{Errno: wire2.ESTALE, Inode: cp(in)}, nil
			}
			n := nchunks(r.Size)
			list := make([]string, n)
			copy(list, content(in.Inline, len(in.Chunks), in.Chunks))
			for _, p := range r.Patch {
				if p.S != "" && !validSha(p.S) {
					return errE(wire2.EINVAL), nil
				}
			}
			for _, p := range r.Patch {
				if p.I < 0 || p.I >= n {
					return errE(wire2.EINVAL), nil
				}
				list[p.I] = p.S
			}
			after.Inline, after.Chunks = "", list
			return Expect{Inode: cp(after)}, func() { *in = *after }
		}
		if len(r.Chunks) == 0 {
			if int64(len(r.Data)) != r.Size || r.Size > wire2.InlineMax {
				return errE(wire2.EINVAL), nil
			}
			after.Inline, after.Chunks = string(r.Data), nil
		} else {
			if len(r.Chunks) != nchunks(r.Size) {
				return errE(wire2.EINVAL), nil
			}
			after.Inline, after.Chunks = "", append([]string(nil), r.Chunks...)
		}
		return Expect{Inode: cp(after)}, func() { *in = *after }
	case wire2.OAppend:
		in := m.ino[r.Ino]
		if in == nil {
			return errE(wire2.ENOENT), nil
		}
		if in.Type != "f" {
			return errE(wire2.EISDIR), nil
		}
		if len(in.Chunks) > 0 || in.Size+int64(len(r.Data)) > wire2.InlineMax {
			return errE(wire2.EFBIG), nil
		}
		after := cp(in)
		after.Ver++
		after.Size += int64(len(r.Data))
		after.Inline += string(r.Data)
		return Expect{Off: in.Size, Inode: cp(after)}, func() { *in = *after }
	}
	return errE(wire2.EINVAL), nil
}

func (m *Model) rename(r *wire2.Req) (Expect, func()) {
	if !validName(r.Name) || !validName(r.Name2) {
		return errE(wire2.EINVAL), nil
	}
	if r.Flags&1 != 0 && r.Flags&2 != 0 {
		return errE(wire2.EINVAL), nil
	}
	sIno, ok := m.dentIno(r.Parent, r.Name)
	if !ok {
		return errE(wire2.ENOENT), nil
	}
	if e := m.dirCheck(r.Parent2); e != 0 {
		return errE(e), nil
	}
	sIn := m.ino[sIno]
	if sIn == nil {
		return errE(wire2.EIO), nil
	}
	sTyp := sIn.Type
	dIno, dOk := m.dentIno(r.Parent2, r.Name2)
	if r.Parent == r.Parent2 && r.Name == r.Name2 {
		return Expect{}, nil
	}
	if sTyp == "d" && r.Parent != r.Parent2 && m.isAncestor(sIno, r.Parent2) {
		return errE(wire2.EINVAL), nil
	}
	p1, n1, p2, n2 := r.Parent, r.Name, r.Parent2, r.Name2
	if r.Flags&2 != 0 {
		if !dOk {
			return errE(wire2.ENOENT), nil
		}
		dIn := m.ino[dIno]
		if dIn != nil && dIn.Type == "d" && p1 != p2 && m.isAncestor(dIno, p1) {
			return errE(wire2.EINVAL), nil
		}
		return Expect{Inode2: dIno}, func() {
			m.setDent(p1, n1, dIno)
			m.setDent(p2, n2, sIno)
			if p1 != p2 {
				m.repoint(sIno, p1, p2)
				m.repoint(dIno, p2, p1)
			}
		}
	}
	var post []func()
	if dOk {
		if r.Flags&1 != 0 {
			return errE(wire2.EEXIST), nil
		}
		if dIno == sIno {
			return Expect{}, nil
		}
		dIn := m.ino[dIno]
		dTyp := ""
		if dIn != nil {
			dTyp = dIn.Type
		}
		switch {
		case sTyp == "d" && dTyp != "d":
			return errE(wire2.ENOTDIR), nil
		case sTyp != "d" && dTyp == "d":
			return errE(wire2.EISDIR), nil
		case dTyp == "d":
			if len(m.kids[dIno]) > 0 {
				return errE(wire2.ENOTEMPTY), nil
			}
			post = append(post, func() { m.reap(dIno) })
		default:
			if dIn != nil {
				if dIn.Nlink > 1 {
					post = append(post, func() { dIn.Nlink-- })
				} else {
					post = append(post, func() { m.reap(dIno) })
				}
			}
		}
	}
	e := Expect{}
	if dOk {
		e.Inode2 = dIno
	}
	return e, func() {
		for _, f := range post {
			f()
		}
		m.delDent(p1, n1)
		m.setDent(p2, n2, sIno)
		if p1 != p2 {
			m.repoint(sIno, p1, p2)
		}
	}
}

// Match compares an actual response against the model's expectation.
func Match(r *wire2.Req, e Expect, a *wire2.Resp, names []string) string {
	if a.Errno != e.Errno {
		return fmt.Sprintf("errno %d, model %d (%s)", a.Errno, e.Errno, a.Detail)
	}
	if e.Errno == wire2.ESTALE && r.Op == wire2.OPublish && e.Inode != nil && a.Inode != nil {
		// the current inode a lost compare-and-swap is answered with
		if d := diffInode(e.Inode, a.Inode); d != "" {
			return "estale answer: " + d
		}
		return ""
	}
	if e.Errno != 0 {
		return ""
	}
	if r.Op == wire2.OAppend {
		// the answer's inode is the state after the whole group (later
		// appends of the same transaction included): check the offset
		// and that the file covers this append
		switch {
		case a.Off != e.Off:
			return fmt.Sprintf("append landed at %d, model %d", a.Off, e.Off)
		case a.Inode == nil:
			return "missing inode in append answer"
		case a.Inode.Size < e.Off+int64(len(r.Data)) || a.Inode.Ver < e.Inode.Ver:
			return fmt.Sprintf("append answer size %d ver %d, model at least %d / %d", a.Inode.Size, a.Inode.Ver, e.Off+int64(len(r.Data)), e.Inode.Ver)
		}
		return ""
	}
	if r.Op == wire2.OCreate && a.Existed != e.Existed {
		return fmt.Sprintf("existed %v, model %v", a.Existed, e.Existed)
	}
	if r.Op == wire2.ORename && e.Inode2 != 0 && (a.Inode2 == nil || a.Inode2.Ino != e.Inode2) {
		return fmt.Sprintf("rename replaced %v, model %d", a.Inode2, e.Inode2)
	}
	if r.Op == wire2.OReaddir {
		want := e.Names
		if a.Cursor != "" && len(names) <= len(want) { // a page: must be the model's prefix
			want = want[:len(names)]
		}
		if strings.Join(names, "/") != strings.Join(want, "/") {
			return fmt.Sprintf("readdir %v, model %v", names, e.Names)
		}
		return ""
	}
	if e.Inode != nil {
		if a.Inode == nil {
			return "missing inode in response"
		}
		if d := diffInode(e.Inode, a.Inode); d != "" {
			return d
		}
	}
	return ""
}

func diffInode(m *MInode, a *wire2.Inode) string {
	switch {
	case m.Ino != 0 && a.Ino != m.Ino:
		return fmt.Sprintf("ino %d, model %d", a.Ino, m.Ino)
	case a.Type != m.Type:
		return fmt.Sprintf("ino %d type %s, model %s", a.Ino, a.Type, m.Type)
	case a.Nlink != m.Nlink:
		return fmt.Sprintf("ino %d nlink %d, model %d", a.Ino, a.Nlink, m.Nlink)
	case m.Type == "f" && a.Ver != m.Ver:
		return fmt.Sprintf("ino %d ver %d, model %d", a.Ino, a.Ver, m.Ver)
	case a.Size != m.Size:
		return fmt.Sprintf("ino %d size %d, model %d", a.Ino, a.Size, m.Size)
	}
	if why := contentMatch(a, m); why != "" {
		return why
	}
	switch {
	case a.Target != m.Target:
		return fmt.Sprintf("ino %d target differs", a.Ino)
	case a.Mode != m.Mode:
		return fmt.Sprintf("ino %d mode %o, model %o", a.Ino, a.Mode, m.Mode)
	}
	return ""
}

// Tree renders the model as path → description (final-state check).
func (m *Model) Tree() map[string]string {
	out := map[string]string{}
	var walk func(dir uint64, path string, depth int)
	walk = func(dir uint64, path string, depth int) {
		if depth > 64 {
			return
		}
		for n := range m.kids[dir] {
			ino := m.dent[dkey{dir, n}]
			in := m.ino[ino]
			p := path + "/" + n
			if in == nil {
				out[p] = "dangling"
				continue
			}
			out[p] = describe(in.Type, in.Nlink, in.Ver, in.Size, in.Inline, in.Chunks, in.Target)
			if in.Type == "d" {
				walk(ino, p, depth+1)
			}
		}
	}
	walk(wire2.RootIno, "", 0)
	return out
}

func describe(typ string, nlink uint32, ver uint64, size int64, inline string, chunks []string, target string) string {
	if typ != "f" {
		ver = 0
	}
	return fmt.Sprintf("%s nl=%d v=%d sz=%d ch=%v t=%s", typ, nlink, ver, size, content(inline, len(chunks), chunks), target)
}

// content: a version's bytes as chunk names. metad may store a small inline
// write as a one-chunk version named by the bytes' sha (content-addressed
// small files) and still attach the bytes to read replies, so inline bytes
// and a one-chunk version of the same bytes are the same content.
func content(inline string, nchunks int, chunks []string) []string {
	if nchunks == 0 {
		if inline == "" {
			return nil
		}
		return []string{shaHex([]byte(inline))}
	}
	return chunks
}

// contentMatch compares a reply's inode content with the model: inline
// bytes, the chunk count, the one-chunk name (C1) and inlined small-file
// bytes (which must hash to that chunk).
func contentMatch(a *wire2.Inode, m *MInode) string {
	mc := content(m.Inline, len(m.Chunks), m.Chunks)
	if a.NChunks == 0 {
		if ac := content(string(a.Inline), 0, nil); fmt.Sprint(ac) != fmt.Sprint(mc) {
			return fmt.Sprintf("ino %d inline differs", a.Ino)
		}
		return ""
	}
	switch {
	case a.NChunks != len(mc):
		return fmt.Sprintf("ino %d nchunks %d, model %d", a.Ino, a.NChunks, len(mc))
	case a.C1 != "" && a.C1 != mc[0]:
		return fmt.Sprintf("ino %d c1 %.12s, model %.12s", a.Ino, a.C1, mc[0])
	case len(a.Inline) > 0 && (a.NChunks != 1 || shaHex(a.Inline) != mc[0]):
		return fmt.Sprintf("ino %d inlined small-file bytes do not match chunk %.12s", a.Ino, mc[0])
	case a.LR != "" && a.LR != listRoot(mc):
		return fmt.Sprintf("ino %d list root %.12s, model list's root %.12s", a.Ino, a.LR, listRoot(mc))
	}
	return ""
}

// listRoot: the clist root name of a chunk list ("" if a name is bad).
func listRoot(l []string) string {
	hs := make([]clist.Hash, len(l))
	for i, s := range l {
		h, err := clist.Parse(s)
		if err != nil {
			return ""
		}
		hs[i] = h
	}
	return clist.Root(hs).String()
}

// modelRoot: the root metad compares a patch's BaseRoot with: the list of a
// chunked version. Inline content metad keeps inline (≤ its InlineKeep, 64
// by default) has none; larger small content is a one-chunk version.
func modelRoot(in *MInode) (string, bool) {
	if in.Type != "f" {
		return "", false
	}
	if len(in.Chunks) == 0 && len(in.Inline) <= 64 {
		return "", false
	}
	return listRoot(content(in.Inline, len(in.Chunks), in.Chunks)), true
}

func validSha(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}
