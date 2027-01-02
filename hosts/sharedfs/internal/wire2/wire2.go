// Package wire2 is the v2 protocol between sfs clients and metad.
// Framing is reused from package wire
// (u32 len | u8 type | u32 jsonlen | json | raw payload).
//
// One TCP connection per client to metad :7600 carries requests (Req), their
// responses (Resp, matched by ID, may arrive out of order) and stream events
// (Events). Requests are pipelined: the client may have many in flight.
// Chunks: HTTP on metad :7601 (same routes as wire: PUT/GET/HEAD /chunk/<sha>,
// POST /chunks/missing). A PUT returns 200 only after the chunk is durable on
// this metad's store AND its peer's (peer durability).
package wire2

import (
	"sync/atomic"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
)

const (
	OpsPort    = 7600
	HTTPPort   = 7601
	InlineMax  = 8 << 10 // file bytes ≤ this live in the inode record
	ChunkSize  = wire.ChunkSize
	RootIno    = 1
	InoRange   = 4096 // inode numbers reserved per AllocInos
	StreamWait = 0
)

// Frame types (distinct from v1).
const (
	FHello   byte = 21 // client → metad: Hello
	FHelloOK byte = 22 // metad → client: HelloOK
	FReq     byte = 23 // client → metad: Req (payload = Req.Data)
	FResp    byte = 24 // metad → client: Resp (payload = Resp.Data)
	FEvents  byte = 25 // metad → client: Events
	FResync  byte = 26 // metad → client: stream gap; drop caches, revalidate
	FError   byte = 27
	// FCred (client → metad): Cred, a fresh credential for the session
	// (sent only to a metad whose HelloOK carried Access). metad answers
	// FCredOK, or FError and closes when it refuses it.
	FCred   byte = 29
	FCredOK byte = 30 // metad → client: Access (the session's scope now)
)

// CodeVolumeDeleted (ErrorMsg.Code, with FError): the volume was deleted.
// A session to it is closed with it, and a hello for it is refused with it;
// a client stops reconnecting and fails every call (client2: ENODEV).
const CodeVolumeDeleted = "volume_deleted"

// CodeStoreMismatch (ErrorMsg.Code, with FError): metad refused the hello
// because its store is not the one the client has seen: another store
// (Hello.Store), one whose volume head is below the client's position
// (Hello.FromStamp), or one without the volume the client has been reading.
// The client keeps its state, adopts nothing of that store, and keeps
// retrying (client2: calls fail with EIO meanwhile).
const CodeStoreMismatch = "store_mismatch"

// AccessHeader carries a client's credential (Hello.Cred, as it is now) on
// its chunk HTTP requests (:7601), so metad can tell whose they are: a
// metad that checks it refuses one for another org's store, and with
// "chunkcred" in -allow one without it (metad access.go chunkAccess).
const AccessHeader = "X-Sfs-Access"

// Cred: an in-band credential refresh.
type Cred struct {
	Cred string `json:"cred"`
}

// Access: the scope metad holds a session to (package access).
type Access struct {
	Mode  string `json:"m"`   // "ro" | "rw"
	Exp   int64  `json:"exp"` // unix s: metad ends the session then unless refreshed
	Nonce string `json:"n"`   // the credential's nonce
}

type Hello struct {
	Volume string `json:"volume"`
	// Org: the volume's org (the control plane's). Its chunks are stored in
	// that org's store of the block volumes (metad orgstore.go); "" names
	// none (a volume stored before orgs keeps the base store).
	Org       string `json:"org,omitempty"`
	ClientID  string `json:"client_id"` // stable per mount ("<host>/<name>")
	Epoch     string `json:"epoch"`     // random per process start
	Create    bool   `json:"create"`
	Subscribe bool   `json:"subscribe"`
	// FromStamp: resume the stream after this versionstamp (hex, 20 hex chars = 10 bytes).
	// "" = from now (head at Hello time). Above the volume's head, the
	// hello is refused (CodeStoreMismatch), and the volume is not created
	// for a hello that has one.
	FromStamp string `json:"from_stamp,omitempty"`
	// Store: the store id (HelloOK.Store) this client was given before; a
	// metad serving another store refuses the hello (CodeStoreMismatch).
	Store string `json:"store,omitempty"`
	// Catchup: a short-lived reader of the log from FromStamp (a client
	// recovering from FResync by diff): it is never resynced for lag; it
	// closes once it has read through the head it wants.
	Catchup bool `json:"cu,omitempty"`
	// NoHistory (with Create, for a new volume only): keep no history rows.
	// Every namespace write is then one row instead of two, at the cost of
	// fork, snapshots and time travel on that volume (refused, as for a
	// volume that predates MVCC).
	NoHistory bool `json:"nohist,omitempty"`
	// Mux: a hostd connection carrying many guest sessions (mux.go).
	Mux bool `json:"mux,omitempty"`
	// Interest filtering at a hostd (mux.go): All = the unfiltered stream;
	// Interest = every inode/dir the client has cached (sent on each connect).
	All          bool     `json:"all,omitempty"`
	Interest     []uint64 `json:"interest,omitempty"`      // cached records
	InterestDirs []uint64 `json:"interest_dirs,omitempty"` // dirs with cached dentries/listings
	// Cred: the control plane's credential scoping this client's host to
	// Volume (package access). A metad that checks credentials refuses a
	// hello without one, or with one for another host or volume.
	Cred string `json:"cred,omitempty"`
}

type HelloOK struct {
	Head string `json:"head"` // current head versionstamp (hex)
	Root Inode  `json:"root"`
	// BatchMark: events of lease batches carry Event.Batch, so a client can
	// tell its own batch events from its own shared-mode events at once.
	BatchMark bool `json:"bm,omitempty"`
	// Filtered: a hostd delivers this session only the events touching its
	// interest set (wire2/mux.go). Events the client learns any other way
	// (a catch-up read of the log) do not widen that set, so such a client
	// must not catch up by diff: it drops its caches instead.
	Filtered bool `json:"flt,omitempty"`
	// Access: metad checked the hello's credential and holds the session to
	// this scope; the client refreshes it with FCred before Exp. Absent: no
	// credential was checked (FCred must not be sent).
	Access *Access `json:"acc,omitempty"`
	// Org: the volume's recorded org (metad volorg.go): a client that was
	// not told one stores its chunks in that org's store.
	Org string `json:"org,omitempty"`
	// Store: the id of the store metad serves (its marker row); "" from a
	// metad that predates it.
	Store string `json:"store,omitempty"`
	// ChunkWait: lease batches may carry ReqL.Needs (metad commits one only
	// once the chunks it names are stored). Absent: a batch is sent only
	// after its chunks' PUTs were answered.
	ChunkWait bool `json:"cw,omitempty"`
	// LockDeleg: a lease holder may serve the locks of a file it alone
	// locks (ReqL.LockDeleg, client2 dlocks.go): another client's lock or
	// lock test on that file recalls the lease first.
	LockDeleg bool `json:"ld,omitempty"`
	// Tails: metad knows Req.Tail. Absent: appended bytes are sent by
	// themselves.
	Tails bool `json:"tls,omitempty"`
	// Held: metad checks the lock a publish names (Req.HeldVer). Absent: it
	// ignores it, and a client that may have that lock no more must not have
	// it applied (client2 conn.go writeReq).
	Held bool `json:"hv,omitempty"`
}

// Inode is the attribute record (FDB ("i", ino)). Inline holds file bytes when
// Size ≤ InlineMax and NChunks == 0.
type Inode struct {
	Ino     uint64 `json:"ino"`
	Type    string `json:"y"` // "f", "d", "l"
	Mode    uint32 `json:"m"` // permission bits only
	Uid     uint32 `json:"u"`
	Gid     uint32 `json:"g"`
	Size    int64  `json:"s"`
	Mtime   int64  `json:"mt"` // unix ns
	Ctime   int64  `json:"ct"`
	Nlink   uint32 `json:"nl"`
	Ver     uint64 `json:"v"`  // data version, +1 per publish/truncate
	NChunks int    `json:"nc"` // chunks of version Ver
	Target  string `json:"t,omitempty"`
	Inline  []byte `json:"il,omitempty"`
	// C1: the chunk name of a small (<= InlineMax) one-chunk version, so a
	// reader fetches it without a getchunks round trip.
	C1 string `json:"c1,omitempty"`
	// LR: the root list block of a chunked version's chunk list (clist):
	// "" for inline, C1 and versions stored as per-chunk rows (older
	// records).
	LR string `json:"lr,omitempty"`
	// Writer: metad-internal (never on the wire): the client id of the last
	// data publish, for "overwritten" events (formerly the ("w", ino) row).
	Writer string `json:"-"`
}

// PatchEnt: chunk I of a patch publish is S ("" = hole). In a merge
// publish (Req.Merge) an entry with M set is a delta instead: chunk I of
// the version current at commit, at the length the new size gives it, with
// the byte ranges R (start, end pairs inside the chunk, ascending,
// disjoint) replaced by the request's next bytes of Data.
type PatchEnt struct {
	I int     `json:"i"`
	S string  `json:"s"`
	M bool    `json:"m,omitempty"`
	R []int64 `json:"r,omitempty"`
}

type Dirent struct {
	Name string `json:"n"`
	Ino  uint64 `json:"i"`
	Type string `json:"y"`
}

// Request ops.
const (
	OLookup   = "lookup"    // Parent, Name → Inode
	OGetattr  = "getattr"   // Ino → Inode
	OReaddir  = "readdir"   // Ino, Cursor(name, exclusive), Limit → Dirents, Cursor ("" = done)
	OCreate   = "create"    // Parent, Name, Mode, Excl, NewIno → Inode (Existed=true if !Excl and it existed)
	OMkdir    = "mkdir"     // Parent, Name, Mode, NewIno → Inode
	OSymlink  = "symlink"   // Parent, Name, Target, NewIno → Inode
	OLink     = "link"      // Ino, Parent, Name → Inode
	OUnlinkIf = "unlink-if" // distinct so an older metad cannot silently ignore IfDest
	OUnlink   = "unlink"    // Parent, Name
	ORmdir    = "rmdir"     // Parent, Name
	ORename   = "rename"    // Parent, Name, Parent2, Name2, Flags (RENAME_NOREPLACE=1, RENAME_EXCHANGE=2)
	OSetattr  = "setattr"   // Ino, Set mask + fields; size change = new version (chunks beyond size dropped)
	OPublish  = "publish"   // Ino, BaseVer (0 = unconditional), Size, Mtime, Chunks (full list for the new version) or Data (inline) → Inode; ESTALE carries the current Inode (with its bytes when <= InlineMax)
	// OAppend: Ino, Data, Mtime → Inode, Off. metad appends Data at the end of the
	// file as it is at commit (it assigns the offset; no base version, no
	// conflict between writers) and answers the offset (Off) the bytes landed
	// at and the inode as committed: the state after the whole transaction,
	// which may hold other writers' appends after this one (group commit;
	// metad/hotfile.go). Idempotent per request id like every mutation.
	// EFBIG: the file is not appendable at metad (the result would exceed
	// InlineMax, or it has chunks); nothing was done, the client publishes
	// the bytes itself (conditional publish + rebase).
	OAppend    = "append"
	OGetChunks = "getchunks" // Ino, Ver, From, Limit → Chunks (sha hex) for that version
	OAllocInos = "allocinos" // → First (reserve [First, First+InoRange))
	OStatfs    = "statfs"
	// OQuota: QUsed, QWant → Quota: a byte budget for this client to grow
	// files with (metad/quota.go).
	OQuota = "quota"
)

// Setattr mask bits.
const (
	SetMode  = 1
	SetUid   = 2
	SetGid   = 4
	SetSize  = 8
	SetMtime = 16
)

// Sent is the newest position of the volume's log a client knew as it first sent a
// request (Req.Since). All copies of the request share it.
type Sent struct{ at atomic.Pointer[string] }

// At: "" if the request has never been sent.
func (s *Sent) At() string {
	if s == nil || s.at.Load() == nil {
		return ""
	}
	return *s.at.Load()
}

// Note: the request goes out now, and head is what its client knows.
func (s *Sent) Note(head string) {
	if s != nil {
		s.at.CompareAndSwap(nil, &head)
	}
}

type Req struct {
	ID uint64 `json:"id"` // unique per connection; also the idempotency key with (ClientID, Epoch)
	Op string `json:"op"`
	// Dl (shared-mode mutations): the client's deadline (unix ns, client
	// clock). metad never starts an attempt of the op after it (FDB retries
	// included): a request held by the network past the deadline the caller
	// was answered ETIMEDOUT at must not take effect later (it would apply an
	// op the application was told had failed). Absolute, not a budget
	// counted from receipt: a request the network held for 20 s would get a
	// fresh budget on arrival, which is exactly the case to stop. Clock skew
	// (metad vs client, s): metad ahead refuses up to s early (an ETIMEDOUT
	// that applied nothing: safe); metad behind may start an attempt up to s
	// late, and an attempt ends within FDB's 5 s transaction limit, so the
	// outcome of an op answered ETIMEDOUT is final at Dl + 5 s + s (readers
	// that resolve it wait that long; the checker waits 6 s, s = 0 on one
	// box, NTP keeps s in milliseconds across boxes). A hostd forwards the
	// field unchanged, and its resend of an unanswered request is the same
	// frame: it cannot extend the deadline. Lease batches carry none (they
	// are idempotent and resent until answered).
	Dl int64 `json:"dln,omitempty"`
	// Since (shared mutations, only on a request sent again): the newest
	// position of the volume's log this client knew as it first sent it, so a
	// record of it has a later one. metad deletes old records and knows up to
	// where (metad TrimOps): if that is later than Since, and there is no
	// record, the request may have been applied, and metad does nothing and
	// answers EFORGOT. Positions are the store's own order: no
	// clock of the client or of a metad counts. Older metads ignore it.
	Since string `json:"sn,omitempty"`
	// First (client-local, never on the wire): Since, for when it is sent again.
	First   *Sent  `json:"-"`
	Ino     uint64 `json:"ino,omitempty"`
	Parent  uint64 `json:"p,omitempty"`
	Name    string `json:"n,omitempty"`
	Parent2 uint64 `json:"p2,omitempty"`
	Name2   string `json:"n2,omitempty"`
	NewIno  uint64 `json:"ni,omitempty"`
	Mode    uint32 `json:"m,omitempty"`
	Uid     uint32 `json:"u,omitempty"`
	Gid     uint32 `json:"g,omitempty"`
	Excl    bool   `json:"x,omitempty"`
	Flags   uint32 `json:"f,omitempty"`
	Set     uint32 `json:"set,omitempty"`
	Size    int64  `json:"s,omitempty"`
	Mtime   int64  `json:"mt,omitempty"`
	Target  string `json:"t,omitempty"`
	BaseVer uint64 `json:"bv,omitempty"`
	// IfIno (unlink; rename: the source): only if the name still names
	// this inode, else ESTALE and nothing done (a client's cleanup of a
	// name it created under a lease it lost must not remove or move
	// another client's file that now has the name)
	IfIno uint64 `json:"ifi,omitempty"`
	// IfDest (rename): what the target name must be, checked in the
	// rename's own transaction: "*" = it exists, "<ino>.<ver>" = it names
	// that inode at that version. Else ESTALE and nothing done (a
	// conditional write's check and its rename are one step).
	IfDest string   `json:"ifd,omitempty"`
	Ver    uint64   `json:"v,omitempty"`
	Chunks []string `json:"c,omitempty"`
	// Patch publish (BaseRoot != ""): the new version's chunk list is the
	// current version's list, cut or extended with holes to Size, with
	// Patch applied. Only if the current list's root is BaseRoot, else
	// ESTALE carrying the current inode (nothing done): the client
	// re-applies its changed chunks to that list and sends again.
	BaseRoot string     `json:"br,omitempty"`
	Patch    []PatchEnt `json:"pt,omitempty"`
	// Merge publish (no BaseRoot, no BaseVer): Patch applies to the version
	// current at commit, so it never conflicts with another writer's.
	// Entries with S are whole chunks this writer wrote; delta entries (M)
	// carry only the bytes it wrote (in Data, in entry order), laid over
	// the current chunk by metad. The size becomes max(current size, Size).
	// Mounts writing disjoint ranges of one chunk all keep their bytes, one
	// round trip each. Older metads answer EINVAL (nothing done).
	Merge bool `json:"mg,omitempty"`
	// Tail (merge publish): the last Tail bytes of Data are appended: behind
	// the version current at commit, and behind Size. Resp.Off says where that
	// was. Older metads answer EINVAL, as for any bytes too many (nothing done).
	Tail int64 `json:"tl,omitempty"`
	// HeldVer, HeldGen (publish): the client has bytes of the file, in this
	// publish or still to come, that were written under a write lock on it,
	// over version HeldVer. HeldGen is the lock lease generation that lock
	// rode on (RespL.LockGen), 0 if metad does not know the lock (any more).
	// If that lease does not hold, the publish applies only if no other
	// client has written the file since HeldVer or holds a lock on it, else
	// ENOLCK carrying the current inode (nothing done). Older metads ignore
	// both (HelloOK.Held).
	HeldVer uint64 `json:"hv,omitempty"`
	HeldGen int64  `json:"hg,omitempty"`
	// HeldTill (client-local, never on the wire): until when the client has
	// that lock for sure, as Dl (0: it may be gone).
	HeldTill int64 `json:"-"`
	// Void (publish): do nothing. If there is a record of this id, it is the answer.
	// Else ESTALE, and metad keeps a record that says so (Resp.Void), deleted in its
	// time as the others: a copy of the request that comes later, however late and to
	// whichever metad, is not done. Older metads ignore it.
	Void   bool   `json:"vd,omitempty"`
	Cursor string `json:"cur,omitempty"`
	From   int    `json:"from,omitempty"`
	// Leaves (getchunks): answer the names of the list's leaf blocks
	// (clist.Fanout chunks each) instead of chunk names; empty for a
	// version without a list tree. A client that holds an older list
	// fetches only the leaves whose names changed.
	Leaves bool `json:"lv,omitempty"`
	Limit  int  `json:"lim,omitempty"`
	// CTO (getattr): an open's close-to-open check. If the inode is inside
	// a subtree another client holds a live lease on, metad recalls that
	// lease (the holder flushes what it acknowledged, closes included)
	// before it reads, as a write into the subtree would: a close the
	// holder returned before this open is then visible. Older metads
	// ignore it (a plain getattr).
	CTO bool `json:"cto,omitempty"`
	// Anc, HC1 (an open's getattr, with CTO): read hints. Anc is the
	// inode's ancestor dirs as the client knows them (parent first, up to
	// the root), HC1 the small chunk it expects the file to name. metad
	// reads the lease rows and parent pointers of those dirs, the inode and
	// that blob row in one round trip to its store instead of one per
	// level; it still checks every pointer it follows, so a stale hint only
	// costs the reads it saved. Older metads ignore them.
	Anc []uint64 `json:"anc,omitempty"`
	HC1 string   `json:"hc1,omitempty"`
	// Done (ORenew): no request of this client epoch with an id below it
	// will be sent again, so metad may trim their idempotency records
	// (client2/opdone.go, metad TrimOps). 0 = not given (older clients).
	Done uint64 `json:"dn,omitempty"`
	// WallNs: client wall clock at capture (bench: visibility latency).
	WallNs  int64  `json:"w,omitempty"`
	DataLen int    `json:"dl,omitempty"`
	Data    []byte `json:"-"` // payload
	// OQuota (metad/quota.go): QUsed = the growth this client has consumed
	// in total (a counter it never lowers), QWant = the bytes more it asks
	// to be able to grow.
	QUsed int64 `json:"qu,omitempty"`
	QWant int64 `json:"qw,omitempty"`
}

// Errno values carried in Resp.Errno (Linux numbering).
const (
	OK        = 0
	ENOENT    = 2
	EIO       = 5
	EEXIST    = 17
	EXDEV     = 18
	ENOTDIR   = 20
	EISDIR    = 21
	EINVAL    = 22
	ENOSPC    = 28
	ENOLCK    = 37 // OLock: the file holds as many lock entries as metad keeps for one
	ENOTEMPTY = 39
	EFBIG     = 27  // OAppend: not appendable at metad (see OAppend)
	ESTALE    = 116 // publish with BaseVer != current Ver
	// ETIMEDOUT: a shared op whose client deadline (Req.Dl) passed before it could commit: not applied.
	ETIMEDOUT = 110
	// EUNKNOWN is a WIRE status, never an errno an application sees: the store did not say whether the op
	// committed (transaction timed out, commit_unknown_result, retries exhausted while the cluster recovers).
	// The client re-sends the same request id inside the op's deadline; metad's idempotency record (mutations),
	// a fresh read (reads), or a re-run (fork answers EEXIST if the first one made it, land completes) resolves it.
	// Only an op still unresolved at its deadline surfaces, as an unknown outcome (client2: ETIMEDOUT + abandon).
	EUNKNOWN = 1001
	// EFORGOT is a wire status too: a request sent again (Req.Since) after the records of its time were
	// deleted. Whether it was applied nobody can say; this copy was not. An application gets EIO.
	EFORGOT = 1002
)

type Resp struct {
	// Resent (client-local, never on the wire): this answer is to a copy
	// sent again (after a reconnect or EUNKNOWN): an earlier copy may have
	// committed even if this one did nothing.
	Resent  bool     `json:"-"`
	ID      uint64   `json:"id"`
	Errno   int      `json:"e,omitempty"`
	Detail  string   `json:"d,omitempty"`
	Inode   *Inode   `json:"in,omitempty"`
	Inode2  *Inode   `json:"in2,omitempty"` // rename: the replaced/exchanged inode, if any
	Dirents []Dirent `json:"de,omitempty"`
	Cursor  string   `json:"cur,omitempty"`
	Chunks  []string `json:"c,omitempty"`
	First   uint64   `json:"first,omitempty"`
	Existed bool     `json:"ex,omitempty"`
	// Void: the request was not done, and never will be (Req.Void)
	Void  bool   `json:"vd,omitempty"`
	Stamp string `json:"st,omitempty"` // versionstamp of the txn's log entry (mutations)
	// Seq: the op's position among the committed ops of a hot-file group
	// that share Stamp (their events are in this order); 0 otherwise.
	Seq int `json:"sq,omitempty"`
	// Off: OAppend, Tail: the file offset the appended bytes landed at.
	Off int64 `json:"off,omitempty"`
	// RetryMs: on EBUSY "shed" answers: wait about this long before
	// resending (admission hint; nothing was done).
	RetryMs int `json:"ra,omitempty"`
	// At: the volume log head the transaction saw, on lookup/getattr results
	// and on a mutation that committed nothing (an errno, or a no-op answer
	// such as an existing file's inode): the facts in this reply hold as of
	// the log at At. A client must not answer from a cache that has not
	// applied the stream through At (client2/proof.go).
	At      string  `json:"at,omitempty"`
	Statfs  *Statfs `json:"sf,omitempty"`
	Quota   *Quota  `json:"qt,omitempty"` // OQuota
	Xattrs  []Xattr `json:"xa,omitempty"` // OGetxattrs (posix.go)
	DataLen int     `json:"dl,omitempty"`
	Data    []byte  `json:"-"`
}

type Statfs struct {
	Files int64 `json:"files"`
	Bytes int64 `json:"bytes"`
	// Max: the volume's byte quota (0 = none set): statfs reports it as the
	// file system's size.
	Max int64 `json:"max,omitempty"`
}

// Quota answers OQuota. Max == 0 without NoRoom: the volume has no byte quota (the client
// stops counting until it asks again). Otherwise the client may grow files
// until its consumed counter reaches Grant, for TTLMs from the request.
type Quota struct {
	Max int64 `json:"max,omitempty"`
	// NoRoom: the quota is 0 (an org with no storage left): Max 0 refuses
	// all growth, it is not "no quota" (an older metad never sends it: a
	// client of one treats Max 0 as none, as before).
	NoRoom bool  `json:"z,omitempty"`
	Used   int64 `json:"used"`  // the volume's logical bytes
	Grant  int64 `json:"grant"` // the client's limit on its consumed counter
	TTLMs  int64 `json:"ttl,omitempty"`
	// Held: the budget other clients hold and have not used yet. A grant
	// short of what was asked while Held covers the shortfall is not a full
	// volume: that budget comes back as its holders renew (0 from an older
	// metad: the client refuses at once, as before).
	Held int64 `json:"held,omitempty"`
}

// Event kinds (stream). One per committed mutation, in versionstamp order.
const (
	EvCreate  = "create"  // Parent, Name, Inode (full record)
	EvMkdir   = "mkdir"   // Parent, Name, Inode
	EvSymlink = "symlink" // Parent, Name, Inode
	EvLink    = "link"    // Parent, Name, Inode
	EvUnlink  = "unlink"  // Parent, Name, Ino (+ Inode if nlink still > 0)
	EvRmdir   = "rmdir"   // Parent, Name, Ino
	EvRename  = "rename"  // Parent, Name, Parent2, Name2, Ino, Flags, Ino2 (replaced or exchanged)
	EvAttr    = "attr"    // Inode (setattr incl. truncate)
	EvPublish = "publish" // Inode (new Ver, Size, NChunks); Prev = previous Ver; Overwrote = clientID of the prior version if different and BaseVer was stale-or-unset
)

type Event struct {
	Stamp     string `json:"st"`
	Kind      string `json:"k"`
	By        string `json:"by"` // ClientID
	Epoch     string `json:"ep,omitempty"`
	Parent    uint64 `json:"p,omitempty"`
	Name      string `json:"n,omitempty"`
	Parent2   uint64 `json:"p2,omitempty"`
	Name2     string `json:"n2,omitempty"`
	Ino       uint64 `json:"ino,omitempty"`
	Ino2      uint64 `json:"ino2,omitempty"`
	Flags     uint32 `json:"f,omitempty"`
	Inode     *Inode `json:"in,omitempty"`
	Prev      uint64 `json:"pv,omitempty"`
	Overwrote string `json:"ow,omitempty"`
	WallNs    int64  `json:"w,omitempty"` // writer's capture time (bench)
	// Batch: the op came from a lease batch (OBatch) of By/Epoch, so that
	// client has applied it locally already (HelloOK.BatchMark).
	Batch bool `json:"lb,omitempty"`
}

type Events struct {
	Events []Event `json:"es"`
	Head   string  `json:"head"`
}

type Resync struct {
	Head string `json:"head"`
}
