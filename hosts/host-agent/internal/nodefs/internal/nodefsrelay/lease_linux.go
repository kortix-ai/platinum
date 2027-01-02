package nodefsrelay

// Directory leases (nodefswire.FeatureDirLease): what the relay answers
// itself while it holds one, and how it keeps the set of names it answers
// from exact.
//
// A lease comes with the MKDIR reply of a directory this guest made
// (NoteGrant, ahead of the reply), so the directory is empty and nobody
// but this guest has used it; or (FeatureLeaseNames) ahead of the reply
// to a LOOKUP, UNLINK or RMDIR in a directory that has names, which the
// grant lists. The relay follows every request that changes names
// (CREATE, MKNOD, MKDIR, SYMLINK, LINK, UNLINK, RMDIR, RENAME) in any
// directory, so one still out when a grant comes is applied to that
// lease's set when its reply comes; while one is out for a name, it
// answers nothing about that name itself. It answers:
//
//   - a LOOKUP of a name not in the set: ENOENT (not cached by the kernel);
//   - a GETATTR of the directory: the attributes the server pushed last
//     (NoteGrant, then NoteAttr ahead of the reply of each request of ours
//     that changed them).
//
// It lets the kernel cache the entries and attributes of the files in the
// directory (regular files with one link, symlinks) for kidTTL, and drops
// those attributes (FUSE_NOTIFY_INVAL_INODE, attributes only, which never
// blocks) whenever the lease ends: a NoteRevoke (then NoteRevoked goes
// back), a reply that does not fit the set, an idle lease, a lost
// connection, or a renewal that did not come back in time.
//
// While it holds the lease on a file's directory, it also answers the
// file's FLUSH (close) itself (FeatureFlushBehind, if the server takes
// them) and sends it on marked: the server makes every later request that
// may change anything wait for it, and a recall waits for it too. So the
// relay tells the server it let go of a lease (NoteRevoked, the IDs of a
// NoteRenew) only once every such FLUSH is sent, with the last request Seq
// sent by then (Node). Not for a file it took a lock on, or one renamed or
// linked into another directory.
//
// The lease runs out on its own LeaseTerm after the request it rests on
// was sent (the MKDIR, then each NoteRenew the server answers), which the
// server counts from later: a relay that never hears the NoteRevoke has
// stopped by the time the server stops waiting for it. The relay ends it
// endEarly before that, so the kernel's copies are gone by then too.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// FUSE opcodes the leases look at.
const (
	opLookup  = 1
	opGetattr = 3
	opSymlink = 6
	opMknod   = 8
	opMkdir   = 9
	opUnlink  = 10
	opRmdir   = 11
	opRename  = 12
	opLink    = 13
	opFlush   = 25
	opGetlk   = 31
	opCreate  = 35
	opRename2 = 45
)

const (
	// leaseIdle: a lease no request has used for this long is given up.
	leaseIdle = 30 * time.Second
	// leaseNamesMax: a directory with more names than this is given up.
	leaseNamesMax = 1 << 16
	// kidSlack is taken off what is left of a lease before the kernel may
	// cache the directory's attributes for that long.
	kidSlack = 20 * time.Millisecond
	// kidTTL is how long the kernel may cache the entry and attributes of
	// a file in a leased directory: the relay drops the attributes when
	// the lease ends, whenever that is. An entry left behind names a file
	// by path only: the server answers ESTALE once the path is another's.
	kidTTL = 30 * time.Second
	// endEarly: a lease not renewed by this long before it runs out is
	// ended (and its files' attributes dropped) by the relay. The leaser
	// looks every leaseTick.
	endEarly  = 250 * time.Millisecond
	leaseTick = 50 * time.Millisecond
	// renewEvery is how often a held lease is renewed.
	renewEvery = nodefswire.LeaseTerm / 4
	// dirAttrMax caps the directory's attributes as the server's own
	// GETATTR replies do (nodefs DirAttrTimeout).
	dirAttrMax = time.Second
	// renameExchange is RENAME_EXCHANGE.
	renameExchange = 2
)

type rlease struct {
	id, node uint64
	until    time.Time
	used     time.Time
	attr     []byte
	names    map[string]struct{}
	busy     map[string]int
	kids     map[uint64]struct{}

	// FLUSHes answered from it not sent yet; what waits for them: the
	// NoteRevoked to send, whether it was given up (dropped).
	behind    int
	revoked   []nodefswire.NoteMsg
	dropAfter bool
}

func (l *rlease) valid(now time.Time) bool { return now.Before(l.until) }

// pendOp is a request whose reply the leases must see.
type pendOp struct {
	op           uint32
	l1, l2       *rlease // the leased parents (rename: old, new)
	n1, n2       uint64  // the parents' node ids
	name1, name2 string
	flags        uint32
	kid          bool      // a GETATTR of a file the kernel may cache long
	at           time.Time // when it was sent (a lease granted with it starts then)
}

// leaseState is the relay's leases. Every field is guarded by lmu.
type leaseState struct {
	leases  map[uint64]*rlease // by directory node id
	byID    map[uint64]*rlease
	kidOf   map[uint64]*rlease
	pend    map[uint64]pendOp
	renewAt map[uint64]time.Time
	cookie  uint64
	dropped []uint64
	// behindU: FLUSHes answered here, whose reply from the server is
	// dropped; locked: files a lock was asked on (their FLUSH goes to
	// the server).
	behindU map[uint64]struct{}
	locked  map[uint64]struct{}
	// draining: leases ended (dropped, revoked) while FLUSHes answered
	// from them are not sent yet, by id: a NoteRevoke of one waits too.
	draining map[uint64]*rlease
}

// maxLocked bounds locked; past it no FLUSH is answered here.
const maxLocked = 1 << 16

func (r *Relay) leaseInit() {
	r.ls = leaseState{leases: map[uint64]*rlease{}, byID: map[uint64]*rlease{}, kidOf: map[uint64]*rlease{},
		pend: map[uint64]pendOp{}, renewAt: map[uint64]time.Time{},
		behindU: map[uint64]struct{}{}, locked: map[uint64]struct{}{}, draining: map[uint64]*rlease{}}
	r.noteOut = make(chan nodefswire.NoteMsg, 256)
}

// cstr is the NUL-terminated string at the start of b, and what follows.
func cstr(b []byte) (string, []byte, bool) {
	i := bytes.IndexByte(b, 0)
	if i < 0 {
		return "", nil, false
	}
	return string(b[:i]), b[i+1:], true
}

// leaseAnswer answers msg itself if a lease lets it (see above).
func (r *Relay) leaseAnswer(msg []byte) bool {
	if len(msg) < nodefswire.FuseInHeaderLen {
		return false
	}
	op := binary.LittleEndian.Uint32(msg[4:])
	if op != opLookup && op != opGetattr {
		return false
	}
	node := binary.LittleEndian.Uint64(msg[16:])
	now := time.Now()
	r.lmu.Lock()
	l := r.ls.leases[node]
	if l == nil || !l.valid(now) {
		r.lmu.Unlock()
		return false
	}
	var out []byte
	switch op {
	case opLookup:
		name, _, ok := cstr(msg[nodefswire.FuseInHeaderLen:])
		if !ok || name == "" || len(name) > 255 {
			break // the server's answer (EINVAL), not ours
		}
		if _, has := l.names[name]; has || l.busy[name] > 0 {
			break
		}
		out = make([]byte, nodefswire.FuseOutHeaderLen)
		e := -int32(syscall.ENOENT)
		binary.LittleEndian.PutUint32(out[4:], uint32(e))
	case opGetattr:
		if len(l.attr) != nodefswire.AttrLen {
			break
		}
		ttl := min(l.until.Sub(now)-kidSlack, dirAttrMax)
		if ttl <= 0 {
			break
		}
		out = make([]byte, nodefswire.FuseOutHeaderLen+16+nodefswire.AttrLen)
		b := out[nodefswire.FuseOutHeaderLen:]
		binary.LittleEndian.PutUint64(b[0:], uint64(ttl/time.Second))
		binary.LittleEndian.PutUint32(b[8:], uint32(ttl%time.Second))
		copy(b[16:], l.attr)
	}
	if out != nil {
		l.used = now
		r.localAnswers.Add(1)
	}
	r.lmu.Unlock()
	if out == nil {
		return false
	}
	binary.LittleEndian.PutUint32(out[0:], uint32(len(out)))
	binary.LittleEndian.PutUint64(out[8:], binary.LittleEndian.Uint64(msg[8:]))
	if writeDev(r.dev, out) == syscall.ENODEV {
		r.fail(errClosedDev)
	}
	return true
}

// leaseTrack notes a request whose reply a lease must see, before it is
// sent.
func (r *Relay) leaseTrack(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen {
		return
	}
	op := binary.LittleEndian.Uint32(msg[4:])
	unique := binary.LittleEndian.Uint64(msg[8:])
	node := binary.LittleEndian.Uint64(msg[16:])
	body := msg[nodefswire.FuseInHeaderLen:]
	var skip int
	switch op {
	case opLookup, opUnlink, opRmdir, opSymlink:
	case opMkdir, opLink, opRename:
		skip = 8
	case opCreate, opMknod, opRename2:
		skip = 16
	case opGetattr:
		r.lmu.Lock()
		if l := r.ls.kidOf[node]; l != nil {
			r.ls.pend[unique] = pendOp{op: op, l1: l, kid: true}
		}
		r.lmu.Unlock()
		return
	default:
		return
	}
	if len(body) < skip {
		return
	}
	r.lmu.Lock()
	defer r.lmu.Unlock()
	// Every one is kept, leased or not: a grant (with names) on its
	// directory may come before its reply. at is taken before it is sent:
	// a lease granted with its reply starts then.
	p := pendOp{op: op, l1: r.ls.leases[node], n1: node, at: time.Now()}
	var flags uint32
	var newdir uint64
	if op == opRename || op == opRename2 {
		newdir = binary.LittleEndian.Uint64(body)
		if op == opRename2 {
			flags = binary.LittleEndian.Uint32(body[8:])
		}
		p.l2 = r.ls.leases[newdir]
		p.n2 = newdir
	}
	n1, rest, ok := cstr(body[skip:])
	if !ok {
		return
	}
	p.name1, p.flags = n1, flags
	if op == opRename || op == opRename2 {
		if p.name2, _, ok = cstr(rest); !ok {
			return
		}
	}
	if p.l1 != nil {
		p.l1.busy[p.name1]++
		p.l1.used = time.Now()
	}
	if p.l2 != nil {
		p.l2.busy[p.name2]++
	}
	r.ls.pend[unique] = p
}

// leaseReply applies reply p (to the kernel next) to the leases, and lets
// the kernel cache what a lease covers for longer. It runs in the reader.
func (r *Relay) leaseReply(p []byte) {
	if len(p) < nodefswire.FuseOutHeaderLen {
		return
	}
	unique := binary.LittleEndian.Uint64(p[8:])
	errno := syscall.Errno(-int32(binary.LittleEndian.Uint32(p[4:])))
	r.lmu.Lock()
	defer r.lmu.Unlock()
	q, ok := r.ls.pend[unique]
	if !ok {
		return
	}
	delete(r.ls.pend, unique)
	body := p[nodefswire.FuseOutHeaderLen:]
	now := time.Now()
	if q.kid {
		if errno == 0 && len(body) >= 16+nodefswire.AttrLen && r.ls.byID[q.l1.id] == q.l1 {
			r.extend(q.l1, body[0:], body[8:], body[16:], 0, now)
		}
		return
	}
	if q.l1 != nil {
		if q.l1.busy[q.name1]--; q.l1.busy[q.name1] <= 0 {
			delete(q.l1.busy, q.name1)
		}
	}
	if q.l2 != nil {
		if q.l2.busy[q.name2]--; q.l2.busy[q.name2] <= 0 {
			delete(q.l2.busy, q.name2)
		}
	}
	if errno == 0 && (q.op == opLookup || q.op == opCreate) {
		r.sizes.named(body)
	}
	live := func(l *rlease) bool { return l != nil && r.ls.byID[l.id] == l }
	has := func(l *rlease, n string) bool { _, ok := l.names[n]; return ok }
	busy := func(l *rlease, n string) bool { return l.busy[n] > 0 }
	l := q.l1
	switch q.op {
	case opLookup:
		if !live(l) || busy(l, q.name1) {
			return
		}
		switch {
		case errno == 0 && len(body) >= 40+nodefswire.AttrLen:
			if !has(l, q.name1) {
				r.dropLease(l) // a name we did not know of: the set is wrong
				return
			}
			nodeid := binary.LittleEndian.Uint64(body)
			if nodeid != 0 && r.extend(l, body[24:], body[36:], body[40:], nodeid, now) {
				setValid(body[16:], body[32:], kidTTL)
			}
		case errno == syscall.ENOENT && has(l, q.name1):
			r.dropLease(l)
		}
	case opCreate, opMknod, opMkdir, opSymlink, opLink:
		if !live(l) {
			return
		}
		switch {
		case errno == 0:
			if len(l.names) >= leaseNamesMax {
				r.dropLease(l)
				return
			}
			l.names[q.name1] = struct{}{}
			if len(body) >= 40+nodefswire.AttrLen {
				nodeid := binary.LittleEndian.Uint64(body)
				if q.op == opLink {
					// The file has another name now, perhaps in a directory
					// no lease covers: stop caching it long.
					if k := r.ls.kidOf[nodeid]; k != nil {
						delete(k.kids, nodeid)
						delete(r.ls.kidOf, nodeid)
						r.invalAttr(nodeid)
					}
					return
				}
				if r.extend(l, body[24:], body[36:], body[40:], nodeid, now) {
					setValid(body[16:], body[32:], kidTTL)
				}
			}
		case errno == syscall.EEXIST && has(l, q.name1):
		default:
			r.dropLease(l)
		}
	case opUnlink, opRmdir:
		if !live(l) {
			return
		}
		switch {
		case errno == 0:
			delete(l.names, q.name1)
		case errno == syscall.ENOENT && !has(l, q.name1):
		case (errno == syscall.ENOTEMPTY || errno == syscall.EISDIR || errno == syscall.ENOTDIR) && has(l, q.name1):
		default:
			r.dropLease(l)
		}
	case opRename, opRename2:
		if errno != 0 {
			if live(q.l1) {
				r.dropLease(q.l1)
			}
			if live(q.l2) {
				r.dropLease(q.l2)
			}
			return
		}
		if q.n1 != q.n2 && live(q.l1) {
			// A file of it may be in another directory now: none of its
			// FLUSHes is answered here (or its attributes cached long)
			// until a LOOKUP finds it again.
			r.unkid(q.l1)
		}
		if q.flags&renameExchange != 0 {
			return // both names are still there
		}
		if live(q.l1) {
			delete(q.l1.names, q.name1)
		}
		if live(q.l2) {
			if len(q.l2.names) >= leaseNamesMax {
				r.dropLease(q.l2)
				return
			}
			q.l2.names[q.name2] = struct{}{}
		}
	}
}

// extend lets the kernel cache the attributes in attr (a reply's
// fuse_attr; valid and nsec its attr_valid fields) for kidTTL, if they are
// a file's l covers: a regular file with one link,
// or a symlink. nodeid (0: already known) becomes one of l's files. It
// reports whether it did. lmu held.
func (r *Relay) extend(l *rlease, valid, nsec, attr []byte, nodeid uint64, now time.Time) bool {
	if len(attr) < nodefswire.AttrLen {
		return false
	}
	mode := binary.LittleEndian.Uint32(attr[60:])
	nlink := binary.LittleEndian.Uint32(attr[64:])
	ok := (mode&syscall.S_IFMT == syscall.S_IFREG && nlink == 1) || mode&syscall.S_IFMT == syscall.S_IFLNK
	if !ok || now.Add(endEarly).After(l.until) {
		return false
	}
	if nodeid != 0 {
		if k := r.ls.kidOf[nodeid]; k != nil && k != l {
			return false
		}
		l.kids[nodeid] = struct{}{}
		r.ls.kidOf[nodeid] = l
	}
	setValid(valid, nsec, kidTTL)
	return true
}

// unkid forgets l's files (their attributes go too). lmu held.
func (r *Relay) unkid(l *rlease) {
	for k := range l.kids {
		if r.ls.kidOf[k] == l {
			delete(r.ls.kidOf, k)
		}
		r.invalAttr(k)
	}
	l.kids = map[uint64]struct{}{}
}

// setValid raises a reply's timeout (seconds at valid, nanoseconds at
// nsec) to d.
func setValid(valid, nsec []byte, d time.Duration) {
	if d <= 0 {
		return
	}
	cur := time.Duration(binary.LittleEndian.Uint64(valid))*time.Second + time.Duration(binary.LittleEndian.Uint32(nsec))
	if cur >= d {
		return
	}
	binary.LittleEndian.PutUint64(valid, uint64(d/time.Second))
	binary.LittleEndian.PutUint32(nsec, uint32(d%time.Second))
}

// invalAttr drops the attributes the kernel caches of node id. Attributes
// only: it takes no lock in the kernel, so it never blocks.
func (r *Relay) invalAttr(id uint64) {
	var b [nodefswire.FuseOutHeaderLen + 24]byte
	binary.LittleEndian.PutUint32(b[0:], uint32(len(b)))
	binary.LittleEndian.PutUint32(b[4:], nodefswire.NotifyInvalInode)
	binary.LittleEndian.PutUint64(b[16:], id)
	off := int64(-1)
	binary.LittleEndian.PutUint64(b[24:], uint64(off))
	writeDev(r.dev, b[:])
}

// endLease forgets l and drops what the kernel caches because of it. lmu
// held.
func (r *Relay) endLease(l *rlease) {
	if r.ls.byID[l.id] != l {
		return
	}
	delete(r.ls.byID, l.id)
	if r.ls.leases[l.node] == l {
		delete(r.ls.leases, l.node)
	}
	for k := range l.kids {
		if r.ls.kidOf[k] == l {
			delete(r.ls.kidOf, k)
		}
		r.invalAttr(k)
	}
	r.invalAttr(l.node)
}

// dropLease gives l up by itself; the server hears at the next NoteRenew,
// once the FLUSHes answered from it are sent. lmu held.
func (r *Relay) dropLease(l *rlease) {
	if r.ls.byID[l.id] != l {
		return
	}
	r.endLease(l)
	if l.behind > 0 {
		l.dropAfter = true
		r.ls.draining[l.id] = l
	} else {
		r.ls.dropped = append(r.ls.dropped, l.id)
	}
	r.leaseDrops.Add(1)
}

// dropAllLeases ends every lease (the connection is gone).
func (r *Relay) dropAllLeases() {
	r.lmu.Lock()
	for _, l := range r.ls.byID {
		r.endLease(l)
	}
	r.ls.dropped = nil
	r.ls.renewAt = map[uint64]time.Time{}
	r.lmu.Unlock()
}

// onNote handles a lease message from the server, in the reader, before
// the replies after it.
func (r *Relay) onNote(p []byte) {
	m, err := nodefswire.DecodeNote(p)
	if err != nil {
		return
	}
	now := time.Now()
	r.lmu.Lock()
	defer r.lmu.Unlock()
	switch m.Kind {
	case nodefswire.NoteGrant:
		q, ok := r.ls.pend[m.Ref]
		if !ok || len(m.Attr) != nodefswire.AttrLen || len(r.ls.byID) >= maxRelayLeases ||
			len(m.Names) > leaseNamesMax || (q.op != opMkdir && q.op != opLookup && q.op != opUnlink && q.op != opRmdir) {
			r.ls.dropped = append(r.ls.dropped, m.Lease) // not taken: the server ends it
			return
		}
		l := &rlease{id: m.Lease, node: m.Node, until: q.at.Add(nodefswire.LeaseTerm), used: now,
			attr: m.Attr, names: make(map[string]struct{}, len(m.Names)), busy: map[string]int{}, kids: map[uint64]struct{}{}}
		if !l.valid(now) {
			r.ls.dropped = append(r.ls.dropped, m.Lease)
			return
		}
		for _, n := range m.Names {
			l.names[n] = struct{}{}
		}
		if old := r.ls.leases[m.Node]; old != nil {
			r.dropLease(old)
		}
		// Requests in the directory still out (sent before the grant)
		// apply to it when their replies come.
		for u, p := range r.ls.pend {
			if p.kid {
				continue
			}
			if p.n1 == m.Node && p.l1 == nil {
				p.l1 = l
				l.busy[p.name1]++
				r.ls.pend[u] = p
			}
			if (p.op == opRename || p.op == opRename2) && p.n2 == m.Node && p.l2 == nil {
				p.l2 = l
				l.busy[p.name2]++
				r.ls.pend[u] = p
			}
		}
		r.ls.leases[m.Node] = l
		r.ls.byID[m.Lease] = l
		r.leaseGrants.Add(1)
	case nodefswire.NoteAttr:
		if l := r.ls.byID[m.Lease]; l != nil && len(m.Attr) == nodefswire.AttrLen {
			l.attr = m.Attr
		}
	case nodefswire.NoteRevoke:
		ans := nodefswire.NoteMsg{Kind: nodefswire.NoteRevoked, Lease: m.Lease, Ref: m.Ref}
		l := r.ls.byID[m.Lease]
		if l != nil {
			r.endLease(l) // the kernel's copies are gone before the answer
		} else {
			l = r.ls.draining[m.Lease] // given up by itself, FLUSHes still out
		}
		if l != nil && l.behind > 0 {
			// After the FLUSHes answered from it are sent.
			l.revoked = append(l.revoked, ans)
			r.ls.draining[l.id] = l
			return
		}
		r.queueNote(ans)
	case nodefswire.NoteRenewed:
		at, ok := r.ls.renewAt[m.Ref]
		if !ok {
			return
		}
		delete(r.ls.renewAt, m.Ref)
		u := at.Add(nodefswire.LeaseTerm)
		for _, l := range r.ls.byID {
			if u.After(l.until) {
				l.until = u
			}
		}
	}
}

// queueNote queues m for the leaser to send. A full queue drops it: the
// server waits for the lease to run out instead.
func (r *Relay) queueNote(m nodefswire.NoteMsg) {
	select {
	case r.noteOut <- m:
	default:
	}
}

// flushBehind answers FLUSH msg itself if a lease covers its file (see
// above): it sends it on marked, then answers the kernel. It reports
// whether it did; msg is then the relay's (retained).
func (r *Relay) flushBehind(msg []byte) bool {
	if len(msg) < nodefswire.FuseInHeaderLen+24 || binary.LittleEndian.Uint32(msg[4:]) != opFlush ||
		!r.behindOK.Load() {
		return false
	}
	node := binary.LittleEndian.Uint64(msg[16:])
	unique := binary.LittleEndian.Uint64(msg[8:])
	if r.writeFailed(unique) {
		return false // the close reports a write that failed
	}
	now := time.Now()
	r.lmu.Lock()
	l := r.ls.kidOf[node]
	_, locked := r.ls.locked[node]
	if l == nil || r.ls.byID[l.id] != l || locked || len(r.ls.locked) >= maxLocked ||
		now.Add(endEarly).After(l.until) {
		r.lmu.Unlock()
		return false
	}
	l.behind++
	l.used = now
	r.ls.behindU[unique] = struct{}{}
	r.lmu.Unlock()
	if h := r.opts.FlushBehindHook; h != nil {
		h()
	}
	binary.LittleEndian.PutUint32(msg[nodefswire.FuseInHeaderLen+8:], nodefswire.FlushBehindMark)
	r.send(msg)
	var out [nodefswire.FuseOutHeaderLen]byte
	binary.LittleEndian.PutUint32(out[0:], uint32(len(out)))
	binary.LittleEndian.PutUint64(out[8:], unique)
	r.lmu.Lock()
	if l.behind--; l.behind == 0 {
		delete(r.ls.draining, l.id)
		for _, m := range l.revoked {
			r.queueNote(m)
		}
		l.revoked = nil
		if l.dropAfter {
			l.dropAfter = false
			r.ls.dropped = append(r.ls.dropped, l.id)
		}
	}
	r.lmu.Unlock()
	r.flushBehinds.Add(1)
	if writeDev(r.dev, out[:]) == syscall.ENODEV {
		r.fail(errClosedDev)
	}
	return true
}

// behindReply: reply p answers a FLUSH answered here already; it is
// dropped.
func (r *Relay) behindReply(p []byte) bool {
	u := binary.LittleEndian.Uint64(p[8:])
	r.lmu.Lock()
	_, ok := r.ls.behindU[u]
	delete(r.ls.behindU, u)
	r.lmu.Unlock()
	return ok
}

// noteLock: a lock is asked on node; its FLUSH goes to the server.
func (r *Relay) noteLock(node uint64) {
	r.lmu.Lock()
	if len(r.ls.locked) < maxLocked {
		r.ls.locked[node] = struct{}{}
	}
	r.lmu.Unlock()
}

var errClosedDev = errors.New("nodefsrelay: fuse connection ended")

// maxRelayLeases bounds the leases the relay holds (the server's own
// bound is the same).
const maxRelayLeases = 4096

// leaser renews the leases while it holds any, gives up idle and expired
// ones, and sends the lease messages the reader queued.
func (r *Relay) leaser() {
	defer r.wg.Done()
	tk := time.NewTicker(leaseTick)
	defer tk.Stop()
	var lastRenew time.Time
	for {
		select {
		case <-r.done:
			return
		case m := <-r.noteOut:
			r.sendNote(m)
		case <-tk.C:
			now := time.Now()
			r.lmu.Lock()
			for _, l := range r.ls.byID {
				if now.Add(endEarly).After(l.until) || now.Sub(l.used) > leaseIdle {
					r.dropLease(l) // not renewed in time, or idle
				}
			}
			if (len(r.ls.byID) == 0 && len(r.ls.dropped) == 0) || now.Sub(lastRenew) < renewEvery {
				r.lmu.Unlock()
				continue
			}
			lastRenew = now
			r.ls.cookie++
			m := nodefswire.NoteMsg{Kind: nodefswire.NoteRenew, Ref: r.ls.cookie}
			if n := len(r.ls.dropped); n > nodefswire.MaxNoteIDs {
				m.IDs = append([]uint64(nil), r.ls.dropped[:nodefswire.MaxNoteIDs]...)
				r.ls.dropped = r.ls.dropped[nodefswire.MaxNoteIDs:]
			} else {
				m.IDs, r.ls.dropped = r.ls.dropped, nil
			}
			r.ls.renewAt[m.Ref] = now // before it is sent: the renewal's start
			r.lmu.Unlock()
			if !r.sendNote(m) {
				r.lmu.Lock()
				delete(r.ls.renewAt, m.Ref)
				r.ls.dropped = append(r.ls.dropped, m.IDs...)
				r.lmu.Unlock()
			}
		}
	}
}

// sendNote writes a lease message if connected.
func (r *Relay) sendNote(m nodefswire.NoteMsg) bool {
	r.wmu.Lock()
	defer r.wmu.Unlock()
	if r.conn == nil {
		return false
	}
	ack := r.recvSeq.Load()
	if m.Kind == nodefswire.NoteRevoked || m.Kind == nodefswire.NoteRenew {
		m.Node = r.sendSeq // every FLUSH answered from what it lets go of is at or below
	}
	if err := writeFrame(r.conn, nodefswire.Note, 0, ack, m.Encode()); err != nil {
		r.conn.Close()
		r.conn = nil
		return false
	}
	r.ackedRecv.Store(ack)
	return true
}

// LeaseStats is what the relay's directory leases did.
type LeaseStats struct {
	Grants, Drops, LocalAnswers, FlushBehinds uint64
	Held                                      int
}

// Leases reports the relay's directory leases.
func (r *Relay) Leases() LeaseStats {
	r.lmu.Lock()
	held := len(r.ls.byID)
	r.lmu.Unlock()
	return LeaseStats{Grants: r.leaseGrants.Load(), Drops: r.leaseDrops.Load(),
		LocalAnswers: r.localAnswers.Load(), FlushBehinds: r.flushBehinds.Load(), Held: held}
}
