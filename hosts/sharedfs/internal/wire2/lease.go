package wire2

// P3 delegations. Additive to wire2.go.
//
// Lease requests use ReqL, which embeds Req, so the JSON is flat (Req's
// fields + ls/gen/ops) and metad decodes every FReq as a ReqL. Responses to
// lease ops are RespL (Resp + gen/exp/res/leases); an old client decoding a
// RespL as Resp just ignores the extra fields.
//
// OBatch inline data: each nested op's Data is carried in the frame payload,
// concatenated in op order; nested Req.DataLen says how many bytes each op
// owns, and the outer DataLen is the total. Use EncodeBatch / DecodeBatch.

const (
	OLease   = "lease"   // Ino (dir) → RespL{Gen, Expires}; EBUSY if held / cooling / covered
	ORenew   = "renew"   // → RespL{Leases}: every lease of (ClientID, Epoch), renewed or lost; its lock lease extended too (with LockReport: reported, RespL.LockRep)
	OUnlease = "unlease" // Ino, Gen → release (ok either way)
	OBatch   = "batch"   // Lease (dir), Gen, Ops → one txn, all-or-nothing; RespL{Results, Expires}
	OPing    = "ping"    // → empty RespL without a transaction (liveness probe)

	FRecall byte = 28 // metad → holder: Recall; flush + unlease

	EBUSY = 16
)

type ReqL struct {
	Req
	MuxReq        // hostd sessions (mux.go)
	Lease  uint64 `json:"ls,omitempty"` // OBatch: the leased dir
	// RB (reads): the sender keeps read-your-writes for its own leases
	// itself (client2 readBarrier), so metad need not order this read after
	// the session's lease batches. A client without it (an older build) is
	// ordered as before.
	RB bool `json:"rb,omitempty"`
	// SO (shared-mode mutations): the sender sends a mutation only after the
	// lease batches it depends on have committed (client2 shared), so metad
	// need not order it after the session's other in-flight lease batches.
	// A client without it (an older build) is ordered as before.
	SO  bool   `json:"so,omitempty"`
	Gen uint64 `json:"gen,omitempty"` // OBatch / OUnlease: lease generation
	Ops []Req  `json:"ops,omitempty"` // OBatch: nested ops, applied in order
	// ReclaimEp (OBatch / OUnlease): act as this earlier epoch of the same
	// client id (a restarted client replays its previous process's journal).
	ReclaimEp string `json:"rep,omitempty"`
	// OFork: fork as of this stamp (hex; "" = now). See fork.go.
	// OSnapshot: the snapshot names this stamp ("" = now).
	AtStamp string `json:"at,omitempty"`
	// OSnapshot: the snapshot's kind (fork.go Snap*); Replace: a snapshot
	// of that name is moved to the new point (a tag moved to another
	// commit) instead of refused EEXIST.
	SnapKind string `json:"sk,omitempty"`
	Replace  bool   `json:"rpl,omitempty"`
	// ORetain: the pass's rules.
	Retain *RetainReq `json:"ret,omitempty"`
	// OVersions: also resolve this time (unix ns) to a read point (fork.go).
	AtTime int64 `json:"att,omitempty"`
	// OReaddir: also return each entry's Inode (RespL.Inodes, parallel to Dirents).
	Plus bool `json:"plus,omitempty"`
	// PlusRaw (OReaddir with Plus): the sender takes the entries' inline
	// file bytes in the frame payload (RespL.InlineLens) instead of inside
	// the JSON. A metad that predates it sends them in the JSON as before.
	PlusRaw bool `json:"plr,omitempty"`
	// OLand (land.go)
	LandMode   string `json:"lm,omitempty"`
	OnConflict string `json:"oc,omitempty"`
	// OLock / OUnlock (land.go)
	LockKind   string `json:"lkk,omitempty"`
	LockType   string `json:"lkt,omitempty"`
	LockStart  int64  `json:"lks,omitempty"`
	LockLen    int64  `json:"lkl,omitempty"`
	LockOwner  uint64 `json:"lko,omitempty"`
	LockWait   bool   `json:"lkw,omitempty"`
	LockWaitMs int64  `json:"lkms,omitempty"` // blocking wait cap (default 30 s)
	LockTest   bool   `json:"lkx,omitempty"`  // F_GETLK: report a conflicting lock, take nothing
	LockOf     uint64 `json:"lkof,omitempty"` // OLockEnd: the id of the OLock
	LockDrop   bool   `json:"lkdr,omitempty"` // OLockEnd: release what it took
	// LockKeep (OLockEnd with LockDrop): what the owner held of that range
	// before the request, which has it again. LockDl: the deadline (Dl) of the
	// OLock, after which no copy of it is granted anyway.
	LockKeep []LockSpan `json:"lkkp,omitempty"`
	LockDl   int64      `json:"lkdl,omitempty"`
	// LockDeleg (with LockTest, Lease, Gen): may this client serve the
	// file's locks itself under its lease Lease (generation Gen)? Yes when
	// that lease is the sender's, live, and covers the file, and no lock
	// entry of anyone is live on it (else EBUSY). A yes marks the file:
	// a metad that says LockDeleg in its hello recalls the lease before
	// any other client's lock or lock test on a marked file (client2
	// dlocks.go).
	LockDeleg bool `json:"lkd,omitempty"`
	// LockReport (ORenew): report the lock lease the renew extended
	// (RespL.LockRep, LockGen, LockNone, LockTTL). A metad that predates
	// it ignores the field and answers without them.
	LockReport bool `json:"lkrep,omitempty"`
	// Needs (OBatch, to a metad whose hello said ChunkWait): chunks whose
	// PUTs this client may still have in flight. metad commits the batch
	// only once each is stored as durably as its PUT's answer says (it
	// waits for those PUTs), so the batch need not wait for them first.
	Needs []string `json:"nd,omitempty"`
}

// Create semantics (additive):
//   - New files start at Ver 1, so a first publish can be conditional
//     (BaseVer 1); BaseVer 0 stays unconditional.
//   - OCreate carrying Data (DataLen > 0, Size == len(Data) ≤ InlineMax, Mtime)
//     = create + first publish in one txn: the new file is Ver 2 with that
//     content. On an existing name without Excl it returns Existed and does
//     not write the data.

type LeaseInfo struct {
	Ino     uint64 `json:"ino"`
	Gen     uint64 `json:"gen"`
	Expires int64  `json:"exp"` // unix ns (metad clock)
	Lost    bool   `json:"lost,omitempty"`
	// Reclaimed: the lease had expired but nobody else had touched its
	// subtree, so this renew re-extended it (sticky leases, metad/lease.go).
	Reclaimed bool `json:"recl,omitempty"`
}

type RespL struct {
	Resp
	Gen     uint64 `json:"gen,omitempty"`
	Expires int64  `json:"exp,omitempty"`
	Results []Resp `json:"res,omitempty"` // OBatch: per-op results, in order
	FailAt  int    `json:"fail_at,omitempty"`
	// FailOutside: op FailAt was rejected only because it is outside the
	// batch's lease subtree (an inode whose stored parent is elsewhere: a
	// hard link). The same op is valid as a shared-mode request.
	FailOutside bool          `json:"fail_out,omitempty"`
	Leases      []LeaseInfo   `json:"leases,omitempty"`
	Snaps       []Snap        `json:"snaps,omitempty"` // OSnapshots
	Retained    *RetainResult `json:"retd,omitempty"`  // ORetain
	Versions    []Version     `json:"vers,omitempty"`  // OVersions
	Inodes      []Inode       `json:"ins,omitempty"`   // OReaddir with Plus
	// InlineLens (OReaddir with Plus and PlusRaw; parallel to Inodes): the
	// length of each inode's Inline bytes, which travel concatenated in
	// order in Data (the frame payload) and are absent from the JSON.
	// Absent: every Inline is in the JSON. Base64 inside JSON cost more
	// than the store read: ~45 ms per 1000-entry page of 8 KiB files.
	InlineLens []int `json:"inl,omitempty"`
	// HasXattrs (OReaddir with Plus, parallel to Dirents): whether the
	// entry's inode has xattrs at this read; false = none, so the client
	// answers listxattr without a getxattrs call. Absent from an older metad.
	HasXattrs []bool `json:"hx,omitempty"`
	// OLand
	Conflicts []Conflict  `json:"conflicts,omitempty"`
	Land      *LandResult `json:"land,omitempty"`
	// OLock: the conflicting lock (EAGAIN / LockTest)
	Lock *LockInfo `json:"lk,omitempty"`
	// LockTTL (ns): the lease metad gives a lock entry (OLock grant; ORenew
	// with LockRep). LockWait (ns, OLock grant): how long metad held the
	// request before granting it. A client bounds the entry's expiry from
	// below on its own clock (send time + LockWait + LockTTL) without
	// comparing clocks with metad.
	LockTTL  int64 `json:"lkttl,omitempty"`
	LockWait int64 `json:"lkwt,omitempty"`
	// LockGen: the generation of the client epoch's lock lease, which every
	// lock entry it holds rides on (metad locks.go). On an OLock grant: the
	// one the new entry rides on. On ORenew with LockRep: the one the renew
	// extended, 0 if none is live; an entry granted under another
	// generation is gone (its lease lapsed). LockNone (with LockRep): the
	// epoch holds no lock entry at all (its entries of a live LockGen were
	// all released by its own unlocks). LockRep absent: no report (a metad
	// that predates it, or its lock renewal failed).
	LockGen  int64 `json:"lkg,omitempty"`
	LockRep  bool  `json:"lkr,omitempty"`
	LockNone bool  `json:"lkn,omitempty"`
	// LockShort (OLockEnd with LockKeep): a write lock is not back. The request
	// had turned it into a read lock, and another owner reads there since.
	LockShort bool `json:"lksh,omitempty"`
}

// LockSpan is a locked range of a file.
type LockSpan struct {
	Type  string `json:"t"`
	Start int64  `json:"s,omitempty"`
	Len   int64  `json:"l,omitempty"` // 0: to EOF
}

type Recall struct {
	Ino uint64 `json:"ino"`
	Gen uint64 `json:"gen"`
	// on a mux connection: the session the recall is for (mux.go)
	Cid string `json:"cid,omitempty"`
	Ep  string `json:"ep,omitempty"`
}

// EncodeBatch sets DataLen on r and its nested ops and returns the payload.
func EncodeBatch(r *ReqL) []byte {
	n := 0
	for i := range r.Ops {
		n += len(r.Ops[i].Data)
	}
	pl := make([]byte, 0, n)
	for i := range r.Ops {
		r.Ops[i].DataLen = len(r.Ops[i].Data)
		pl = append(pl, r.Ops[i].Data...)
	}
	r.DataLen = len(pl)
	return pl
}

// DecodeBatch assigns nested ops' Data from the frame payload. The lengths
// come from the sender: each is checked against what is left of the
// payload, never summed first (1 then MaxInt64 would wrap the sum negative
// and pass a check of off+n).
func DecodeBatch(r *ReqL, payload []byte) bool {
	off := 0
	for i := range r.Ops {
		n := r.Ops[i].DataLen
		if n < 0 || n > len(payload)-off {
			return false
		}
		if n > 0 {
			r.Ops[i].Data = payload[off : off+n : off+n]
		}
		off += n
	}
	return true
}
