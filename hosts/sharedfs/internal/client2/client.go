// Package client2 is the sfs v2 FUSE client of shared volumes.
//
// Every namespace op is one synchronous request to metad. The client keeps an
// inode cache, per-dir dentry caches and a chunk-granular data cache
// (<cache>/data/<ino>), all kept fresh by metad's event stream.
package client2

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Config struct {
	Metad      string // host:7600
	HTTP       string // host:7601
	Vol        string
	Org        string // the volume's org: whose store holds its chunks ("" none)
	Cache      string
	ID         string
	Mountpoint string

	EntryTimeout time.Duration
	AttrTimeout  time.Duration
	// NegTimeout: how long the kernel caches a negative dentry in a shared
	// (not leased) dir. Default 0 = not at all (as NFS lookupcache=positive):
	// such an answer may be older than a create the server reports to this
	// client a moment later (mkdir -> EEXIST), and the kernel's negative
	// dentry cannot be invalidated before that mkdir returns (proof.go).
	// Leased dirs are authoritative and cache negatives for leasedTimeout.
	NegTimeout time.Duration
	CTO        string // "stream" (default) | "strict"
	AsyncClose bool   // close returns before the publish commits (bench only)
	Notify     bool   // watch replay: IN_ATTRIB for remote changes via setxattr(user.pt.notify)
	// ReqTimeout is the deadline of every request to metad and of every op
	// waiting for one (incl. a self-fenced lease): the FUSE op then fails
	// with ETIMEDOUT instead of hanging. Requests are retried (same id) on
	// every reconnect inside it. Default 15 s = lease TTL (the longest a
	// correct op may wait, for a dead holder's lease) + 5 s, the same bound
	// metad uses before it answers EBUSY.
	ReqTimeout time.Duration
	// JournalSync: how often lease journals are fsynced (host-crash window).
	JournalSync time.Duration
	// OnLoss is called with acknowledged ops that will never be applied.
	OnLoss func([]LostOp)
	// OnChange / ChangeURL receive the paths other clients changed (notify.go).
	OnChange  ChangeSink
	ChangeURL string
	Debug     string // debug HTTP addr (/stats)
	// Record: record the chunks READs first touch, saved as /.sfs-rec/<Record>
	// (record.go). Replay: prefetch /.sfs-rec/<Replay> at mount start.
	Record    string
	Replay    string
	FuseDebug bool
	Verbose   bool
	NoLeases  bool // P3 delegations off (pure shared mode)
	// NoLockDeleg: every lock op goes to metad, none is served under a
	// directory lease (dlocks.go). A/B and tests.
	NoLockDeleg bool
	// AppendPublish: O_APPEND data is published as before the hot-file
	// change (conditional publish of the whole file, rebase on ESTALE,
	// one publish per close under the file lock). A/B only.
	AppendPublish bool

	// Exp: kernel-interface experiments (fastfuse branch only), a comma list
	// of names (see exps.go). MaxWrite/MaxBackground: FUSE init knobs.
	Exp           string
	MaxWrite      int
	MaxBackground int
	SpinRead      time.Duration // FUSE reader spins this long before blocking (0 = block)

	// sfs swarm hooks (nil in the FUSE client). OnEvents runs on the stream
	// decoder goroutine for every FEvents frame, in order, before the
	// applier sees it (recvNs = WallNow at arrival); keep it cheap. OnOp sees every wire
	// request with its response (nil = timeout) and local invoke/complete
	// times, for the history checker.
	// Cache budgets (cachebudget.go): CacheBytes splits one byte budget
	// across the inode, dentry and listing caches; MaxInodes / MaxDirents /
	// MaxListEnts set entry counts directly. 0 = unbounded.
	CacheBytes  int64
	MaxInodes   int
	MaxDirents  int
	MaxListEnts int

	OnEvents func(es []wire2.Event, recvNs int64)
	OnOp     func(req *wire2.ReqL, pl []byte, resp *wire2.RespL, inv, cmp int64)

	// Cred: the control plane's current credential for this volume (cred.go),
	// read at every connect and polled every CredPoll; a new one is sent to
	// metad on the live connection. nil = none. OnCred is told the nonce of
	// each credential metad accepted.
	Cred     func() string
	CredPoll time.Duration
	OnCred   func(nonce string)

	// TLS: the metads' pins (sfstls.OpenPins). Set, every leg to metad
	// (ops, catch-up, chunks) is TLS verified against them and never falls
	// back to plaintext; nil = plaintext.
	TLS *sfstls.Pins
}

func (c *Config) defaults() {
	if c.EntryTimeout == 0 {
		c.EntryTimeout = time.Second
	}
	if c.AttrTimeout == 0 {
		c.AttrTimeout = time.Second
	}
	if c.CTO == "" {
		c.CTO = "stream"
	}
	if c.ReqTimeout == 0 {
		c.ReqTimeout = 15 * time.Second
	}
	if c.JournalSync == 0 {
		c.JournalSync = time.Second
	}
	if c.Exp == "" {
		c.Exp = os.Getenv("SFS_EXP") // fastfuse gates: run any test/checker with the experiments on
	}
	if c.CacheBytes == 0 && c.MaxInodes == 0 {
		// cache budget for any test/checker run (cachebudget.go), MiB
		if mb, err := strconv.ParseInt(os.Getenv("SFS_CACHE_MB"), 10, 64); err == nil && mb > 0 {
			c.CacheBytes = mb << 20
		}
	}
	if c.ID == "" {
		h, _ := os.Hostname()
		c.ID = h + "/" + filepath.Base(c.Mountpoint)
	}
}

type dirc struct {
	ents     map[string]wire2.Dirent
	complete bool
	// ver moves on every change to ents or complete (c.mu). A cached
	// listing (posix.go listCache) is keyed by this dirc and its ver, so a
	// change to one dir never invalidates another dir's listing.
	ver uint64
	// subdirs: entries of type "d" in ents, trash dirs left out (dirNlink).
	// Kept by set and del, so a dir's link count costs nothing to answer
	// however many entries it has: every create's reply carries it.
	subdirs int
}

func subdirEnt(name string, e wire2.Dirent) bool { return e.Type == "d" && !isTrashName(name) }

func (d *dirc) set(name string, e wire2.Dirent) {
	if old, ok := d.ents[name]; ok && subdirEnt(name, old) {
		d.subdirs--
	}
	if subdirEnt(name, e) {
		d.subdirs++
	}
	d.ents[name] = e
	d.ver++
}

func (d *dirc) del(name string) {
	if old, ok := d.ents[name]; ok {
		if subdirEnt(name, old) {
			d.subdirs--
		}
		delete(d.ents, name)
	}
	d.ver++
}

func (d *dirc) incomplete() { d.complete = false; d.ver++ }

type Client struct {
	cfg   Config
	epoch string
	k     *conn

	// metadOrdered: request ids sent without ReqL.SO, for metad to order
	// after the session's in-flight lease batches (sendAround)
	metadOrdered sync.Map

	omu   sync.Mutex
	opens map[uint64]opOpen // request ids that may still be sent (opdone.go)

	st      *store
	log     *log.Logger
	dataDir string

	// selfSyncs: kernelSync calls in flight per inode (kernelsync.go);
	// relLater: releases waiting for one, per inode (releaseLater)
	selfMu    sync.Mutex
	selfSyncs map[uint64]int
	relLater  map[uint64]*relLater

	mu     sync.Mutex // inodes, dirs, files, knodes
	inodes map[uint64]*wire2.Inode
	dirs   map[uint64]*dirc
	files  map[uint64]*fileData
	// openFiles: the files open on this mount (opens > 0), for the lock
	// scope (locks.go)
	openFiles map[*fileData]struct{}
	late      lateSet // lateclose.go
	knodes    map[uint64]*node

	amu       sync.Mutex
	allocNxt  uint64
	allocEnd  uint64
	allocNext uint64        // a prefetched range (First), 0 = none
	allocWait chan struct{} // closed when the refill in flight ends
	// allocErr: the last refill was refused for good (a read-only or
	// foreign credential): the waiting create fails with it, not a timeout
	allocErr syscall.Errno

	emu       sync.Mutex
	econd     *sync.Cond
	evq       []wire2.Events
	applying  []wire2.Events // taken off evq, being applied (interest.go)
	evqT      []int64        // receive time (unix ns) of each evq frame
	pendSince atomic.Int64   // receive time of the oldest frame not yet applied (0 = none): fresh()
	fqmu      sync.Mutex
	fqcond    *sync.Cond
	fq        []rawFrame   // event/resync frames read off the socket, not yet decoded (decoder)
	rawSince  atomic.Int64 // receive time of the oldest frame in fq (0 = none): fresh()
	resyncs   []string
	resyncing atomic.Bool

	smu          sync.Mutex
	scond        *sync.Cond
	appliedStamp string
	// doneStamp: the highest stamp ALL of whose events the stream has
	// applied. A shared group (metad/sgroup.go) commits many ops under one
	// stamp and its events apply one by one: appliedStamp reaches the stamp
	// at the group's first event, doneStamp after its last. An op settles
	// (its result is in the caches) only when its stamp is done.
	doneStamp string
	unsettled string        // highest acked stamp a settle gave up on (smu)
	acked     string        // highest commit stamp metad answered this client with (smu; Head)
	helloHead string        // the volume's head as the last connection began (smu; knownHead)
	caught    string        // the stream has applied the log through here (smu; proof.go)
	evGen     atomic.Uint64 // bumped per applied event: reads that raced one are not cached
	// fillMu orders cache fills against event application: the applier
	// holds it (W) while it applies an event and advances the applied
	// stamp; a fill holds it (R) from its evGen / applied-stamp check
	// through its write, so no event lands between the check and the
	// write (a fill that checked, then lost the CPU, wrote a reply older
	// than the event just applied and rolled the cache back for good). A
	// fill never waits for it (TryRLock): while an event is being applied
	// the read is simply not cached, so a stuck applier never blocks reads.
	fillMu sync.RWMutex
	// rootList: closed once the mount's read of the root's listing
	// (prefetchRoot) is done; nil before it starts
	rootList atomic.Pointer[chan struct{}]
	// lostNames: names this client created under a lease it then lost
	// (the creates were reported lost) -> the inode it believed they name.
	// Its own later unlink or rename of such a name goes out conditional
	// on that inode (ReqL IfIno): the name may be another client's by now.
	lostMu    sync.Mutex
	lostNames map[nameKey]uint64

	dl              *deleg
	testNoRenew     bool // tests: simulate a holder that stops renewing
	testNoFence     bool
	renewOut        atomic.Int32                      // renew requests sent and not answered yet (renewer)
	testApplyDelay  atomic.Int64                      // tests: ns slept before applying each event (a lagging applier)
	testHold        atomic.Bool                       // tests: the applier stalls (a lagging stream)
	testRecv        recvGate                          // tests: frames held before this client receives them (lag upstream)
	noAppendOp      atomic.Bool                       // metad answered OAppend "unknown op": publish O_APPEND data instead
	noChunkAppend   atomic.Bool                       // metad places appends only in inline files: publish O_APPEND data to a file with chunks
	noMerge         atomic.Bool                       // metad refused a merge publish (EINVAL): classic publishes only (merge.go)
	noChunkWait     atomic.Bool                       // tests: never name in-flight chunks in a batch (wait for uploads first)
	noDelta         atomic.Bool                       // metad answered a delta PUT 400 (it predates them): whole chunks only
	noCreateData    atomic.Bool                       // metad took no content on a create: create, then publish (ops.go createEntryWith)
	testDropPublish atomic.Bool                       // tests: the next publish commits but its response is dropped
	testAfterBatch  atomic.Pointer[func([]wire2.Req)] // tests: called by the flusher after a lease batch committed
	testNoUpload    atomic.Bool                       // tests: background chunk uploads never finish (the process dies first)
	opmu            sync.RWMutex                      // shared mutations hold R; lease activation holds W
	dvers           dirVers                           // per-dir change versions (dirver.go)
	rv              revals                            // FUSE open retry revalidation (reval.go)
	pf              proofs                            // names / inodes a direct reply spoke for (proof.go; mu)

	// testCall, if set before Start, stands between this client and its metadata calls (tests only)
	testCall func(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno)
	// testCallL, if set before Start, stands between this client and its lease and lock requests (tests only)
	testCallL func(req wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno)

	lmu    sync.Mutex
	losses []LostOp // reported losses (loss.go)

	amuAb     sync.Mutex
	abandoned map[uint64]time.Time // ino/dir touched by a request that timed out

	chq     *changeQ     // change notifications (notify.go)
	at      atimes       // per-mount atime (posix.go)
	xc      xattrCache   // user.* xattrs (posix.go)
	names   nameMap      // last seen names (notify.go)
	lockTTL atomic.Int64 // metad's lock lease (ns): RespL.LockTTL, else measured from Expires
	locks   lockTable    // advisory locks held through metad (locks.go)
	dlocks  dlockTable   // locks served under a directory lease (dlocks.go)
	exps    expSet       // fastfuse experiments (exps.go)

	reclaimOnce sync.Once
	reclaimQ    chan deadFile // dead cache files deleted off the op path (memfile.go)

	bud budgets // cache budgets (cachebudget.go; c.mu)

	root   *node
	server *fuse.Server
	notif  *notifier
	stats  stats
	q      quota // quota.go
	stop   chan struct{}
	sw     subWake // recalls of subleased leases (sublease.go)
	gmu    sync.Mutex
	gone   goneState // the volume was deleted (gone.go)

	fs  *fetchSched // chunk fetch scheduling and read-ahead (readahead.go)
	rec *recorder   // access recording, nil when off (record.go)

	replayStats replayStats
}

type stats struct {
	rtt            samples
	publishLat     samples
	applyLag       samples
	reqs           atomic.Int64
	unknownRetries atomic.Int64 // re-sends after an EUNKNOWN reply (outcome unknown at the store)
	events         atomic.Int64
	eventsLate     atomic.Int64 // out-of-order events skipped (hostd late events)
	publishes      atomic.Int64
	createData     atomic.Int64 // shared creates that carried the file's content (one transaction, no publish)
	patches        atomic.Int64 // publishes sent as a patch on the base list
	deltaPuts      atomic.Int64 // chunks PUT as a delta on their base chunk (wire2/delta.go)
	needBatches    atomic.Int64 // lease batches sent naming chunks still being PUT (ReqL.Needs)
	wbNamed        atomic.Int64 // write-behind PUTs named in a batch instead of waited for (wbOpen)
	dlockOps       atomic.Int64 // lock ops served under a directory lease (dlocks.go)
	dlockFiles     atomic.Int64 // files whose locks started being served under a lease
	dlockRefused   atomic.Int64 // of the starts asked of metad, refused
	patchStale     atomic.Int64 // patches refused (another writer's version): rebased and resent
	merges         atomic.Int64 // merge publishes (merge.go)
	fills          atomic.Int64 // unfilled chunks completed from their base (merge.go)
	leavesReused   atomic.Int64 // list leaves kept from the previous version (same name)
	leavesFetched  atomic.Int64 // list leaves fetched for a new version
	appendRounds   atomic.Int64 // OAppend requests (one per round per file)
	appendFallback atomic.Int64 // EFBIG: appended by conditional publish instead
	shedRetries    atomic.Int64 // EBUSY shed answers waited out (RetryMs)
	chunkFetch     atomic.Int64
	overwrites     atomic.Int64
	reconnects     atomic.Int64
	storeRefused   atomic.Int64 // hellos refused: another store, or one behind this client (conn.go refusedStore)
	resyncs        atomic.Int64
	catchups       atomic.Int64 // resyncs recovered by reading the log (catchup.go)
	catchupFails   atomic.Int64
	catchupEvents  atomic.Int64
	forgets        atomic.Int64 // kernel FORGETs that dropped a node (fs.go OnForget)
	kernDrops      atomic.Int64 // dentries of evicted records the kernel was asked to drop (cachebudget.go)
	catchupBytes   atomic.Int64
	keepCache      atomic.Int64
	pageRuns       atomic.Int64 // write-back runs sent (pagebase.go)
	c1Known        atomic.Int64 // merge publishes whose answer named the list (merge.go c1Keep)
	c1Kept         atomic.Int64 // ... whose cached chunk hashed to it and stayed present
	openGetattr    atomic.Int64
	replacedAttr   atomic.Int64 // GETATTRs of a renamed-over node answered with its last attrs (fs.go)
	mtimeFolded    atomic.Int64 // utimes of a file being written here carried by its publish (foldMtime)
	leases         atomic.Int64
	releases       atomic.Int64
	recalls        atomic.Int64
	subleases      atomic.Int64 // sublease terms given (sublease.go)
	localOps       atomic.Int64
	batches        atomic.Int64
	batchFails     atomic.Int64
	lostOps        atomic.Int64
	lateSaved      atomic.Int64 // files saved after their last close could not (lateclose.go)
	lateGivenUp    atomic.Int64 // those whose unsaved bytes were given up
	batchLat       samples
	recallLat      samples // FRecall received -> released (holder side)
	batchSplits    atomic.Int64
	sharedOutside  atomic.Int64 // batch ops metad found outside the lease, applied in shared mode
	droppedStale   atomic.Int64 // batch ops dropped because their inode was gone (nothing to change)
	backpressure   atomic.Int64
	cancelled      atomic.Int64
	treeDeletes    atomic.Int64
	treeDropped    atomic.Int64
	treeRetired    atomic.Int64
	listCacheHits  atomic.Int64
	listCacheMiss  atomic.Int64
	cfrClones      atomic.Int64
	cacheDirOpens  atomic.Int64
	coalesced      atomic.Int64
	salvaged       atomic.Int64 // ops before a rejected one in a batch, committed again as their own batch
	leaseFences    atomic.Int64 // leases that self-fenced (no renew confirmed in time)
	locksLost      atomic.Int64 // locks marked lost (locks.go): EIO until closed
	fenceShared    atomic.Int64 // ops sent in shared mode because their lease was self-fenced
	renewSlow      atomic.Int64 // renews answered after more than renewSlowAfter
	renewLate      atomic.Int64 // of those, answered after the old TTL/4 renew deadline (dropped before)
	renewFails     atomic.Int64 // renews that got no answer (timeout, connection) or an error
	renewMaxUs     atomic.Int64 // slowest renew answer
	replayedOps    atomic.Int64
	reclaims       atomic.Int64
	leaseLosses    atomic.Int64
	trashRotations atomic.Int64 // trash dirs retired while their lease is held (rmtree.go)
	timeouts       atomic.Int64
	pings          atomic.Int64
	deadConns      atomic.Int64
	rd             [rdN]atomic.Int64 // where lookups / getattrs were answered (rd* below)
	frameWait      samples           // event frame received -> taken by the applier
	readBarriers   atomic.Int64      // server reads that waited for this client's own unacked lease ops
	readLoads      atomic.Int64      // dirs loaded under our lease because this mount read them busily (readLoad)
}

// read-path sources (Stats "reads"): cache hits and why a read went to metad.
const (
	rdLookupLeased = iota
	rdLookupCache
	rdLookupNotFresh
	rdLookupPinned
	rdLookupNoDir
	rdLookupNoEnt
	rdLookupNoInode
	rdLookupForced
	rdAttrLeased
	rdAttrCache
	rdAttrNotFresh
	rdAttrPinned
	rdAttrNoInode
	rdAttrForced
	rdN
)

var rdNames = [rdN]string{"lookup_leased", "lookup_cache", "lookup_srv_notfresh", "lookup_srv_pinned", "lookup_srv_nodir",
	"lookup_srv_noent", "lookup_srv_noinode", "lookup_srv_forced", "attr_leased", "attr_cache", "attr_srv_notfresh",
	"attr_srv_pinned", "attr_srv_noinode", "attr_srv_forced"}

func newEpoch() string {
	b := make([]byte, 6)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// New prepares a client: cache dirs (data cache wiped: P1 keeps no
// persistent chunk bitmap) and the metad connection.
func New(cfg Config) (*Client, error) {
	cfg.defaults()
	c := &Client{
		cfg:       cfg,
		epoch:     newEpoch(),
		st:        newStoreTLS(cfg.HTTP, cfg.Vol, cfg.Org, cfg.ID, cfg.TLS),
		log:       log.New(os.Stderr, "sfs2 ", log.LstdFlags|log.Lmicroseconds),
		dataDir:   filepath.Join(cfg.Cache, "data"),
		inodes:    map[uint64]*wire2.Inode{},
		dirs:      map[uint64]*dirc{},
		files:     map[uint64]*fileData{},
		selfSyncs: map[uint64]int{},
		relLater:  map[uint64]*relLater{},
		openFiles: map[*fileData]struct{}{},
		knodes:    map[uint64]*node{},
		stop:      make(chan struct{}),
		gone:      goneState{ch: make(chan struct{})},
		fs:        newFetchSched(),
	}
	if cfg.Record != "" {
		c.rec = newRecorder()
	}
	c.q.every, c.q.wait = grantRenew, quotaWait // read once, here: tests change them between clients
	// a chunk request waits out a metad restart for as long as a publish
	// under a lease waits for its batch (journal.go: 4 x ReqTimeout)
	c.st.attempt, c.st.outage = cfg.ReqTimeout, putMax(c)
	c.st.cred = c.cred // chunk requests carry the session's credential (metad access.go chunkAccess)
	c.econd = sync.NewCond(&c.emu)
	c.fqcond = sync.NewCond(&c.fqmu)
	c.scond = sync.NewCond(&c.smu)
	// P1 keeps no persistent chunk bitmap: start with an empty data cache.
	// Move the old one aside and delete it in the background (it can hold
	// 100k files; mount readiness must not wait for that).
	if _, err := os.Stat(c.dataDir); err == nil {
		old := fmt.Sprintf("%s.old.%d", c.dataDir, time.Now().UnixNano())
		if os.Rename(c.dataDir, old) == nil {
			go os.RemoveAll(old)
		} else {
			os.RemoveAll(c.dataDir)
		}
	}
	if olds, _ := filepath.Glob(c.dataDir + ".old.*"); len(olds) > 0 {
		go func() {
			for _, o := range olds {
				os.RemoveAll(o)
			}
		}()
	}
	if err := os.MkdirAll(c.dataDir, 0o700); err != nil {
		return nil, err
	}
	c.dl = newDeleg()
	c.initBudgets()
	// <cache>/local held this mount's private node_modules & co before
	// every name became shared: tool caches, rebuilt on the volume
	if old := filepath.Join(cfg.Cache, "local"); dirExists(old) {
		c.logf("removing %s: names kept local to this mount are shared now (rebuild them on the volume)", old)
		go os.RemoveAll(old)
	}
	c.k = newConn(c)
	c.notif = newNotifier(c)
	return c, nil
}

// Start connects and runs the background loops (no FUSE).
func (c *Client) Start() error {
	if err := c.k.dial(); err != nil {
		return err
	}
	root := c.k.hello.Root
	if root.Ino == 0 {
		root.Ino = wire2.RootIno
		root.Type = "d"
	}
	c.putInode(&root)
	c.setApplied(c.k.stamp.Load().(string))
	c.setDone(c.k.stamp.Load().(string))
	c.setCaught(c.k.stamp.Load().(string))
	go c.k.loop(c.stop)
	go c.decoder()
	go c.applier()
	go c.notif.run()
	go c.notif.replay()
	go c.renewer()
	go c.k.health(c.stop)
	go c.k.credLoop(c.stop)
	go c.openPublisher()
	go c.lateSaver()
	go c.quotaLoop()
	c.startChanges()
	// before anything else touches the volume: a new-epoch op inside a
	// previous run's leased subtree would break that lease (lease.go)
	c.replayJournals()
	return nil
}

func (c *Client) Close() {
	select {
	case <-c.stop:
	default:
		close(c.stop)
	}
	c.fqmu.Lock()
	c.fqcond.Broadcast() // the decoder exits
	c.fqmu.Unlock()
	c.k.wmu.Lock()
	if c.k.nc != nil {
		c.k.nc.Close()
	}
	c.k.wmu.Unlock()
}

func (c *Client) logf(f string, a ...any) { c.log.Printf(f, a...) }

// deadline of an op that starts now (Config.ReqTimeout).
func (c *Client) deadline() time.Time { return time.Now().Add(c.cfg.ReqTimeout) }

// reqCtx: a context bounded by the request deadline (chunk HTTP).
func (c *Client) reqCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), c.cfg.ReqTimeout)
}

// progressCtx: the context of a transfer made of many chunk PUTs (a
// file's upload). It ends when no chunk PUT of this client has succeeded
// for ReqTimeout, not after a fixed time. The client's PUTs share one
// connection pool, so a large upload behind the write-behind's queue (or a
// busy store) takes as long as its bytes take while chunks keep landing;
// a stalled store still fails it. A store no metad of which takes requests
// (restarting, or killed with no other up: store.retry) is waited for up to
// putMax since its last stored chunk instead.
func (c *Client) progressCtx() (ctx context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(context.Background())
	start := time.Now().UnixNano()
	done := make(chan struct{})
	go func() {
		t := time.NewTicker(c.cfg.ReqTimeout / 8)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case now := <-t.C:
				last := max(start, c.st.lastPut.Load())
				bound := c.cfg.ReqTimeout
				if c.st.unavailableFor() > 0 {
					bound = putMax(c)
				}
				if now.UnixNano()-last > int64(bound) {
					cancel(fmt.Errorf("no chunk stored for %v: %w", bound, context.DeadlineExceeded))
					return
				}
			}
		}
	}()
	return ctx, func() { close(done); cancel(nil) }
}

func (c *Client) vlogf(f string, a ...any) {
	if c.cfg.Verbose {
		c.log.Printf(f, a...)
	}
}

// maxApplyLag: SPEC2 "trust the cache if the stream is connected and its lag
// < 100 ms". The lag that matters is how long a received frame has waited to
// be applied (an applier stuck behind a slow event, a stalled host): such a
// client has been told of changes its caches do not show yet.
const maxApplyLag = 100 * time.Millisecond

// fresh: the stream is connected, not resyncing, applied every acked commit
// of this client and has no received frame waiting longer than maxApplyLag,
// so caches can be trusted. Otherwise reads ask metad (proof.go: the rule).
func (c *Client) fresh() bool {
	if c.resyncing.Load() || !c.k.connected() {
		return false
	}
	now := time.Now().UnixNano()
	if ps := c.pendSince.Load(); ps != 0 && now-ps > int64(maxApplyLag) {
		return false
	}
	if rs := c.rawSince.Load(); rs != 0 && now-rs > int64(maxApplyLag) {
		return false // received, not even decoded yet
	}
	c.smu.Lock()
	behind := c.unsettled != "" && c.doneStamp < c.unsettled
	c.smu.Unlock()
	return !behind
}

// ---- inode allocation ----

func (c *Client) allocIno() (uint64, syscall.Errno) {
	deadline := c.deadline()
	c.amu.Lock()
	for {
		if c.allocNxt != 0 && c.allocNxt < c.allocEnd {
			n := c.allocNxt
			c.allocNxt++
			// half the range used: fetch the next one in the background, so
			// local creates under a lease do not stall on metad (and keep
			// going during a short partition)
			if c.allocNext == 0 && c.allocWait == nil && c.allocEnd-c.allocNxt < wire2.InoRange/2 {
				c.refillLocked(time.Time{}, true)
			}
			c.amu.Unlock()
			c.xc.put(nil, n) // a new inode has no xattrs (any later change logs EvAttr)
			return n, 0
		}
		if c.allocNext != 0 {
			c.allocNxt, c.allocEnd, c.allocNext = c.allocNext, c.allocNext+wire2.InoRange, 0
			continue
		}
		if c.allocWait == nil {
			c.refillLocked(deadline, false)
		}
		w := c.allocWait
		c.amu.Unlock()
		select { // wait for the refill in flight, within this op's deadline
		case <-w:
		case <-time.After(time.Until(deadline)):
			return 0, syscall.ETIMEDOUT
		}
		c.amu.Lock()
		if e := c.allocErr; e != 0 {
			c.allocErr = 0
			c.amu.Unlock()
			return 0, e
		}
		if c.allocNxt >= c.allocEnd && c.allocNext == 0 && c.allocWait == nil && time.Now().After(deadline) {
			c.amu.Unlock()
			return 0, syscall.ETIMEDOUT
		}
	}
}

// refillLocked starts one OAllocInos (amu held; the call runs unlocked).
func (c *Client) refillLocked(deadline time.Time, spare bool) {
	w := make(chan struct{})
	c.allocWait = w
	go func() {
		dl := deadline
		if dl.IsZero() {
			dl = c.deadline()
		}
		r, errno := c.callLD(wire2.ReqL{Req: wire2.Req{Op: wire2.OAllocInos}}, dl)
		c.amu.Lock()
		if errno == syscall.EROFS || errno == syscall.EACCES {
			c.allocErr = errno
		}
		if errno == 0 {
			if spare || (c.allocNxt != 0 && c.allocNxt < c.allocEnd) {
				c.allocNext = r.First
			} else {
				c.allocNxt, c.allocEnd = r.First, r.First+wire2.InoRange
			}
		}
		c.allocWait = nil
		close(w)
		c.amu.Unlock()
	}()
}

// ---- metadata cache ----

func (c *Client) putInode(in *wire2.Inode) {
	if in == nil || in.Ino == 0 {
		return
	}
	cp := *in
	c.mu.Lock()
	if old := c.inodes[in.Ino]; old == nil || old.Ver < in.Ver || (old.Ver == in.Ver && old.Ctime <= in.Ctime) {
		c.putInodeL(in.Ino, &cp)
	}
	c.mu.Unlock()
}

// read results are cached only if no event was applied while they were in
// flight (else they may be older than the cache).
func (c *Client) cacheRead(gen uint64, f func()) {
	if !c.fillMu.TryRLock() {
		return // an event is being applied right now: this read may be older; don't cache it (never wait on the applier)
	}
	defer c.fillMu.RUnlock()
	if c.evGen.Load() == gen {
		f()
	}
}

// cacheReadAt: as cacheRead, and with At (the log head the read saw) only
// if the read is not older than what the stream has applied.
func (c *Client) cacheReadAt(gen uint64, at string, f func()) {
	if !c.fillMu.TryRLock() {
		return // an event is being applied right now (see cacheRead)
	}
	defer c.fillMu.RUnlock()
	if at != "" && c.olderThanApplied(at) {
		return
	}
	if c.evGen.Load() == gen {
		if h := testFillHook.Load(); h != nil {
			(*h)(c)
		}
		f()
	}
}

// applyLate applies a mutation's own result to the caches when settle gave
// up on its event (stamp: its commit). Under fillMu no event is applied in
// between: if the stream has meanwhile applied that commit (and so maybe
// newer changes of the same names) the result is not written; otherwise it
// is the newest state known here. Never waits: with an event being applied
// the result is not written, and the unsettled stamp keeps reads on metad
// until the stream has it.
func (c *Client) applyLate(stamp string, f func()) {
	if h := testLateHook.Load(); h != nil {
		(*h)(c)
	}
	if !c.fillMu.TryRLock() {
		return
	}
	defer c.fillMu.RUnlock()
	if stamp != "" && c.appliedReached(stamp) {
		return
	}
	f()
}

// appliedReached: the stream has applied stamp (or later).
func (c *Client) appliedReached(st string) bool {
	c.smu.Lock()
	defer c.smu.Unlock()
	return c.appliedStamp >= st
}

// testLateHook: tests only: runs in applyLate before it takes fillMu.
var testLateHook atomic.Pointer[func(c *Client)]

// testFillHook: tests only: runs in a cache fill between its checks and its
// write (an event arriving right there must not be undone by the fill).
var testFillHook atomic.Pointer[func(c *Client)]

// olderThanApplied: st is below the newest stamp the stream applied.
func (c *Client) olderThanApplied(st string) bool {
	c.smu.Lock()
	defer c.smu.Unlock()
	return st != "" && st < c.appliedStamp
}

func (c *Client) setApplied(st string) {
	c.smu.Lock()
	if st > c.appliedStamp {
		c.appliedStamp = st
	}
	c.scond.Broadcast()
	c.smu.Unlock()
}

// setDone: the stream has applied every event of st (and of every stamp
// before it).
func (c *Client) setDone(st string) {
	c.smu.Lock()
	if st > c.doneStamp {
		c.doneStamp = st
	}
	c.scond.Broadcast()
	c.smu.Unlock()
}

// noteAcked records the commit stamp of an answered request.
func (c *Client) noteAcked(st string) {
	c.smu.Lock()
	if st > c.acked {
		c.acked = st
	}
	c.smu.Unlock()
}

// Head is a stamp of the volume at least as new as every commit metad has
// answered this client for and every event its stream has applied ("" when
// there is neither): a reply to a write can name the volume's state after
// it without asking metad again.
func (c *Client) Head() string {
	c.smu.Lock()
	defer c.smu.Unlock()
	return max(c.acked, c.doneStamp)
}

// knownHead is the newest log position this client has heard of (wire2.Req.First).
func (c *Client) knownHead() string {
	st := c.k.stamp.Load().(string)
	c.smu.Lock()
	defer c.smu.Unlock()
	return max("0", st, c.acked, c.doneStamp, c.helloHead) // "0": before every position
}

// settle waits until the stream applied the event of our own mutation (and
// therefore every commit before it): the caches then reflect the commit in
// order. It waits for every event of the stamp (doneStamp), not the first:
// ops of one shared group share a stamp, and ours may be its last event.
// false = stream not there in time (caller applies the result itself).
func (c *Client) settle(stamp string) bool {
	if stamp == "" {
		return false
	}
	deadline := time.Now().Add(2 * time.Second)
	t := time.AfterFunc(2*time.Second, func() { c.smu.Lock(); c.scond.Broadcast(); c.smu.Unlock() })
	defer t.Stop()
	c.smu.Lock()
	defer c.smu.Unlock()
	for c.doneStamp < stamp {
		if time.Now().After(deadline) {
			c.logf("settle: stream did not reach %s (at %s)", stamp, c.doneStamp)
			// the caches are now known to be older than an acknowledged
			// commit: nothing may be served from them until the stream has
			// applied it (else a read after this op can see a state from
			// before it: git's lock + read-ref then builds on a stale ref)
			if stamp > c.unsettled {
				c.unsettled = stamp
			}
			return false
		}
		c.scond.Wait()
	}
	return true
}

func (c *Client) cachedInode(ino uint64) *wire2.Inode {
	c.mu.Lock()
	defer c.mu.Unlock()
	if in := c.inodes[ino]; in != nil {
		c.touchInodeL(ino)
		cp := *in
		return &cp
	}
	return nil
}

func (c *Client) setDirent(parent uint64, name string, in *wire2.Inode) {
	c.mu.Lock()
	d := c.dirs[parent]
	if d == nil {
		d = &dirc{ents: map[string]wire2.Dirent{}}
		c.putDirL(parent, d)
	}
	d.set(name, wire2.Dirent{Name: name, Ino: in.Ino, Type: in.Type})
	if h := testDirentHook.Load(); h != nil {
		(*h)(c, parent, name, in.Ino, "setDirent")
	}
	c.mu.Unlock()
	c.setParent(in.Ino, parent)
	c.dirChanged(parent)
}

// testDirentHook: tests only: every cache write of a name (c.mu held).
var testDirentHook atomic.Pointer[func(c *Client, parent uint64, name string, ino uint64, why string)]

func (c *Client) delDirent(parent uint64, name string) (wire2.Dirent, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.dirs[parent]
	if d == nil {
		return wire2.Dirent{}, false
	}
	e, ok := d.ents[name]
	d.del(name)
	c.dirChanged(parent)
	return e, ok
}

func (c *Client) getattr(ino uint64, force bool) (*wire2.Inode, syscall.Errno) {
	return c.getattrAt(ino, force, false)
}

// getattrAt: getattr; cto marks an open's check (Req.CTO: metad first
// recalls another client's lease over the file).
func (c *Client) getattrAt(ino uint64, force, cto bool) (*wire2.Inode, syscall.Errno) {
	if cto && !c.inoLoaded(ino) && !c.isLoaded(ino) {
		c.readLoad(c.parentOf(ino)) // an open in a dir we read busily under our lease
	}
	if c.inoLoaded(ino) || c.isLoaded(ino) { // authoritative under our lease
		if in := c.cachedInode(ino); in != nil {
			c.stats.rd[rdAttrLeased].Add(1)
			return in, 0
		}
	}
	switch {
	case force:
		c.stats.rd[rdAttrForced].Add(1)
	case !c.fresh():
		c.stats.rd[rdAttrNotFresh].Add(1)
	case c.attrPinned(ino):
		c.stats.rd[rdAttrPinned].Add(1)
	default:
		if in := c.cachedInode(ino); in != nil {
			c.stats.rd[rdAttrCache].Add(1)
			return in, 0
		}
		c.stats.rd[rdAttrNoInode].Add(1)
	}
	dl := c.deadline()
	if errno := c.readBarrier(c.parentOf(ino), dl); errno != 0 {
		return nil, errno
	}
	if errno := c.readBarrier(ino, dl); errno != 0 { // a leased dir itself
		return nil, errno
	}
	gen := c.evGen.Load()
	req := wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: cto}
	if cto {
		req.Anc, req.HC1 = c.ctoHints(ino)
	}
	r, errno := c.call(req)
	if errno != 0 {
		if errno == syscall.ENOENT && r != nil {
			c.distrustInode(ino, r.At) // and every cached name pointing at it (proof.go)
		}
		return nil, errno
	}
	c.cacheReadAt(gen, r.At, func() { c.putInode(r.Inode) })
	c.pinRead(0, "", ino, r.At)
	if fd := c.fileIf(ino); fd != nil {
		fd.observe(r.Inode)
	}
	if cto {
		c.noteRead(c.parentOf(ino))
	}
	return r.Inode, 0
}

// ctoHints: what an open's check will read at metad besides the inode, as
// this mount knows it (Req.Anc, Req.HC1): the inode's ancestor dirs up to
// the root, and the small chunk its cached record names. metad reads them
// all in one round trip to its store; a hint that is out of date only costs
// metad the reads it would have made anyway.
func (c *Client) ctoHints(ino uint64) ([]uint64, string) {
	var anc []uint64
	c.dl.lmu.RLock()
	for p := c.dl.parent[ino]; p != 0 && len(anc) < 64; p = c.dl.parent[p] {
		anc = append(anc, p)
		if p == wire2.RootIno {
			break
		}
	}
	c.dl.lmu.RUnlock()
	var c1 string
	c.mu.Lock()
	if in := c.inodes[ino]; in != nil && in.NChunks == 1 && in.Size <= wire2.InlineMax {
		c1 = in.C1
	}
	c.mu.Unlock()
	return anc, c1
}

func (c *Client) lookup(parent uint64, name string) (*wire2.Inode, syscall.Errno) {
	return c.lookupAt(parent, name, false)
}

// lookupAt: server = skip the shared cache (a retry after metad said the
// inode a cached answer named is gone).
func (c *Client) lookupAt(parent uint64, name string, server bool) (*wire2.Inode, syscall.Errno) {
	in, _, errno := c.lookupSrc(parent, name, server)
	return in, errno
}

// lookupSrc: lookupAt, and whether the answer is authoritative as of now:
// metad's reply (the name's inode and attrs read in one transaction) or a
// subtree this client holds the lease on and has loaded. An open can use
// such an answer as is: no second round trip in which the inode can go.
func (c *Client) lookupSrc(parent uint64, name string, server bool) (*wire2.Inode, bool, syscall.Errno) {
	in, src, errno := c.lookupSrc1(parent, name, server)
	return in, src, errno
}

func (c *Client) lookupSrc1(parent uint64, name string, server bool) (*wire2.Inode, bool, syscall.Errno) {
	if !server {
		c.awaitRootList(parent)
	}
	if !server && !c.isLoaded(parent) {
		c.readLoad(parent) // a lookup in a dir we read busily under our lease
	}
	if c.isLoaded(parent) {
		c.mu.Lock()
		e, in, ok := c.dirent(parent, name)
		var cp wire2.Inode
		if in != nil {
			cp = *in
		}
		c.mu.Unlock()
		if !ok {
			return nil, false, syscall.ENOENT
		}
		if in != nil {
			c.setParent(e.Ino, parent)
			c.stats.rd[rdLookupLeased].Add(1)
			return &cp, true, 0
		}
	}
	switch {
	case server:
		c.stats.rd[rdLookupForced].Add(1)
	case !c.fresh():
		c.stats.rd[rdLookupNotFresh].Add(1)
	case c.namePinned(parent, name):
		c.stats.rd[rdLookupPinned].Add(1)
	default:
		c.mu.Lock()
		d := c.dirs[parent]
		why := rdLookupNoDir
		if d != nil {
			e, ok := d.ents[name]
			if ok {
				if in := c.inodes[e.Ino]; in != nil && !c.goneLocked(e.Ino) {
					cp := *in
					c.mu.Unlock()
					c.stats.rd[rdLookupCache].Add(1)
					return &cp, false, 0
				}
				why = rdLookupNoInode
			} else {
				// Not in the listing, even a complete one: metad answers. The
				// stream can be behind a create another mount has already
				// closed or fsynced by more than fresh() sees (frames metad
				// has not sent yet), and an open of that name must find it
				// (close-to-open). Only a leased, loaded dir answers ENOENT
				// itself (above), as the kernel caches no negative entry in a
				// shared dir (Config.NegTimeout).
				why = rdLookupNoEnt
			}
		}
		c.mu.Unlock()
		c.stats.rd[why].Add(1)
	}
	if errno := c.readBarrier(parent, c.deadline()); errno != 0 {
		return nil, false, errno
	}
	gen := c.evGen.Load()
	r, errno := c.call(wire2.Req{Op: wire2.OLookup, Parent: parent, Name: name})
	if testRacedRead.Load() {
		c.evGen.Add(1) // tests: an event frame arrived while this read was in flight
	}
	if errno != 0 {
		if errno == syscall.ENOENT && r != nil && r.At != "" && !c.olderThanApplied(r.At) {
			c.mu.Lock()
			if d := c.dirs[parent]; d != nil {
				if _, ok := d.ents[name]; ok { // the cache is older than this answer
					d.del(name)
					d.incomplete()
				}
			}
			c.mu.Unlock()
			c.pinRead(parent, name, 0, r.At)
		}
		return nil, false, errno
	}
	c.cacheReadAt(gen, r.At, func() { c.putInode(r.Inode); c.setDirent(parent, name, r.Inode) })
	c.pinRead(parent, name, r.Inode.Ino, r.At)
	if fd := c.fileIf(r.Inode.Ino); fd != nil {
		fd.observe(r.Inode)
	}
	c.noteRead(parent)
	return r.Inode, true, 0
}

// readdir returns the full listing, from cache when complete; a fetched
// listing also prefetches the children's attrs (pipelined) because the
// kernel's READDIRPLUS looks each one up.
func (c *Client) readdir(ino uint64) ([]wire2.Dirent, syscall.Errno) {
	ents, _, _, errno := c.readdirC(ino)
	return ents, errno
}

// readdirC is readdir; src, ver: the answer is the content of the dirc src
// at ver (cached or just installed), nil if it was not cached.
func (c *Client) readdirC(ino uint64) (_ []wire2.Dirent, src *dirc, ver uint64, _ syscall.Errno) {
	c.awaitRootList(ino)
	return c.readdirC1(ino, 0)
}

// rootListPages: the most pages of the root's listing the mount reads
// ahead (prefetchRoot). A larger root is not read ahead at all.
const rootListPages = 1

// prefetchRoot reads the root's listing, with its entries' attrs, right
// after the hello, while the kernel mount is set up (Mount): the first readdir of
// the root and the first lookups in it (every path walk starts there) are
// then answered from the cache instead of each waiting for a round trip.
// The listing is installed as any fetched one is (readdirC1: not when an
// event raced it), so it is no staler than one the first readdir fetches.
// A root of more than rootListPages pages is left to the readdir that wants it.
func (c *Client) prefetchRoot() {
	done := make(chan struct{})
	c.rootList.Store(&done)
	go func() {
		defer close(done)
		c.readdirC1(wire2.RootIno, rootListPages)
	}()
}

// awaitRootList: a readdir or lookup in the root while the mount's read of
// the root's listing (prefetchRoot) is in flight waits for it, then
// answers from what it installed (or asks metad itself, as without it).
func (c *Client) awaitRootList(dir uint64) {
	if dir != wire2.RootIno {
		return
	}
	if p := c.rootList.Load(); p != nil {
		select {
		case <-*p:
		case <-c.stop:
		}
	}
}

// readdirC1: readdirC; maxPages > 0 reads at most that many pages and
// answers ENOSPC, caching nothing, if the listing has more.
func (c *Client) readdirC1(ino uint64, maxPages int) (_ []wire2.Dirent, src *dirc, ver uint64, _ syscall.Errno) {
	if l := c.leaseFor(ino); l != nil && l.usableNow() && !c.isLoaded(ino) {
		c.loadDir(l, ino) // our subtree: load it authoritatively (flushes first)
	}
	if (c.fresh() && !c.namePinned(ino, "")) || c.isLoaded(ino) {
		c.mu.Lock()
		if d := c.dirs[ino]; d != nil && d.complete {
			c.touchDirL(ino)
			out := make([]wire2.Dirent, 0, len(d.ents))
			for _, e := range d.ents {
				out = append(out, e)
			}
			v := d.ver
			c.mu.Unlock()
			return out, d, v, 0
		}
		c.mu.Unlock()
	}
	if errno := c.readBarrier(ino, c.deadline()); errno != 0 {
		return nil, nil, 0, errno
	}
	gen := c.evGen.Load()
	all, plus, noXa, errno := c.readdirPlusN(ino, maxPages)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	c.cacheRead(gen, func() { c.xc.put(nil, noXa...) })
	d := &dirc{ents: make(map[string]wire2.Dirent, len(all)), complete: true}
	for _, e := range all {
		d.set(e.Name, e)
		c.setParent(e.Ino, ino)
	}
	if !c.fillMu.TryRLock() {
		return all, nil, 0, 0 // an event is being applied: don't cache a possibly stale listing
	}
	if c.evGen.Load() != gen {
		c.fillMu.RUnlock()
		return all, nil, 0, 0 // raced with an event: don't cache a possibly stale listing
	}
	c.mu.Lock()
	c.putDirL(ino, d)
	dver := d.ver
	if h := testDirentHook.Load(); h != nil {
		for n, e := range d.ents {
			(*h)(c, ino, n, e.Ino, "readdir-install")
		}
	}
	c.dirLoaded(ino)
	var need []uint64
	for i, e := range all {
		if plus[i] != nil {
			if old := c.inodes[e.Ino]; old == nil || old.Ver <= plus[i].Ver {
				c.putInodeL(e.Ino, plus[i])
			}
			continue
		}
		if c.inodes[e.Ino] == nil {
			need = append(need, e.Ino)
		}
	}
	c.mu.Unlock()
	c.fillMu.RUnlock() // before the prefetch: its fills take it again
	c.prefetchAttrs(need)
	return all, d, dver, 0
}

// readdirPlus lists a dir (all pages); with metad's readdir-plus each entry
// comes with its inode (plus[i] nil when the server didn't send one), and
// noXa lists the entries metad says have no xattrs.
func (c *Client) readdirPlus(ino uint64) (all []wire2.Dirent, plus []*wire2.Inode, noXa []uint64, _ syscall.Errno) {
	return c.readdirPlusN(ino, 0)
}

// readdirPlusN: readdirPlus; maxPages > 0: a listing of more pages than
// that answers ENOSPC.
func (c *Client) readdirPlusN(ino uint64, maxPages int) (all []wire2.Dirent, plus []*wire2.Inode, noXa []uint64, _ syscall.Errno) {
	cursor := ""
	for page := 1; ; page++ {
		r, errno := c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: ino, Cursor: cursor, Limit: 1000}, Plus: true, PlusRaw: true})
		if errno != 0 {
			return nil, nil, nil, errno
		}
		if errno := takeInline(r); errno != 0 {
			return nil, nil, nil, errno
		}
		all = append(all, r.Dirents...)
		for i, e := range r.Dirents {
			if len(r.Inodes) == len(r.Dirents) && r.Inodes[i].Ino == e.Ino {
				in := r.Inodes[i]
				plus = append(plus, &in)
			} else {
				plus = append(plus, nil)
			}
			if len(r.HasXattrs) == len(r.Dirents) && !r.HasXattrs[i] {
				noXa = append(noXa, e.Ino)
			}
		}
		// an empty page with a cursor that moved on is not the end (an
		// older metad can send one); a cursor that did not move is
		if r.Cursor == "" || r.Cursor <= cursor {
			break
		}
		if page == maxPages {
			return nil, nil, nil, syscall.ENOSPC
		}
		cursor = r.Cursor
	}
	return all, plus, noXa, 0
}

// takeInline puts the inline bytes a readdirplus answer carried in its
// payload (RespL.InlineLens) back into its inodes. An answer whose lengths
// do not match its payload is refused (EIO): an inode left without the
// bytes it names would read as zeros.
func takeInline(r *wire2.RespL) syscall.Errno {
	if r.InlineLens == nil {
		return 0
	}
	if len(r.InlineLens) != len(r.Inodes) {
		return syscall.EIO
	}
	off := 0
	for i, n := range r.InlineLens {
		if n < 0 || n > wire2.InlineMax || off+n > len(r.Data) {
			return syscall.EIO
		}
		if n > 0 {
			r.Inodes[i].Inline = r.Data[off : off+n : off+n]
		}
		off += n
	}
	if off != len(r.Data) {
		return syscall.EIO
	}
	return 0
}

func (c *Client) prefetchAttrs(inos []uint64) {
	if len(inos) == 0 {
		return
	}
	sem := make(chan struct{}, 128)
	var wg sync.WaitGroup
	for _, ino := range inos {
		sem <- struct{}{}
		wg.Add(1)
		go func(ino uint64) {
			defer func() { <-sem; wg.Done() }()
			gen := c.evGen.Load()
			r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
			if errno == 0 {
				c.cacheRead(gen, func() { c.putInode(r.Inode) })
			}
		}(ino)
	}
	wg.Wait()
}

type nameKey struct {
	parent uint64
	name   string
}

func (c *Client) noteLostName(parent uint64, name string, ino uint64) {
	if parent == 0 || name == "" || ino == 0 {
		return
	}
	c.lostMu.Lock()
	if c.lostNames == nil {
		c.lostNames = map[nameKey]uint64{}
	}
	c.lostNames[nameKey{parent, name}] = ino
	c.lostMu.Unlock()
}

// takeLostName: the inode a lost create left this client believing name
// has (0: none); consumed by the conditional op.
func (c *Client) takeLostName(parent uint64, name string) uint64 {
	c.lostMu.Lock()
	defer c.lostMu.Unlock()
	k := nameKey{parent, name}
	ino := c.lostNames[k]
	delete(c.lostNames, k)
	return ino
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}
