// Package metad is the metadata service of shared volumes (protocol in
// package wire2). Stateless: every namespace op is one
// strictly serializable KV (FoundationDB) transaction; the volume log is
// versionstamped and tailed into client streams. Also serves the chunk store.
//
// Contract notes (decisions the client relies on):
//   - Requests on one connection run concurrently, except that a request
//     waits for earlier in-flight requests touching the same inode, dentry
//     or (for readdir) directory; so create→publish→rename pipelines are safe.
//   - Mutations that change nothing (create !excl of an existing file,
//     rename onto itself) return Errno 0 with Stamp "" and log no event.
//   - Parent dir mtime/nlink are NOT updated by dentry ops (avoids hot-dir
//     txn conflicts). Dir Nlink is 2.
//   - Chunked content: chunk i covers [i*ChunkSize, i*ChunkSize+len); a
//     missing row ("" in getchunks) or bytes past a chunk's end read as zero
//     up to Size. Publish with Chunks needs len == ceil(Size/ChunkSize).
//   - Unlinked inodes move to ("hist", ino, ver); getchunks(ino, ver) keeps
//     working for open handles.
//   - FResync{Head}: the stream continues after Head on the same connection.
//   - Chunk PUT replies with header X-Sfs-Durability: node|peer.
package metad

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"os/signal"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type Config struct {
	Listen string
	HTTP   string
	KV     string // "pg" | "fdb" (built with -tags fdb) | "mem" (tests)
	KVArg  string // pg DSN, or fdb cluster file
	Prefix string // top-level key prefix ("sfs"; tests use their own)
	// ReadOnlyStore: never write the store marker (a server that is never
	// served, over a store it must not change: the store copy's verifier).
	ReadOnlyStore bool
	Chunks        string // chunk store dir
	Fsync         bool   // fsync chunk files
	Peer          string // peer metad HTTP base URL for chunk replication
	Allow         string
	SubQueue      int64
	// S3 chunk tier (credentials from env S3_ACCESS_KEY / S3_SECRET_KEY)
	S3Endpoint, S3Region, S3Bucket, S3Prefix string
	S3Access, S3Secret                       string
	Durability                               string // node | peer | s3 ("" = node, or peer with -peer)
	CacheMax                                 int64  // local chunk cache bytes (0 = unbounded); only S3-confirmed chunks are evicted

	// InlineKeep: files up to this size stay inline in the inode; larger
	// ones up to InlineMax are stored as a deduped chunk (0 = 64, <0 = all
	// <= InlineMax inline, the pre-dedupe behaviour).
	InlineKeep int

	// VolRoot: the block volumes' store root in the bucket ("<prefix>/vol",
	// the control plane's PT_S3_PREFIX + "/vol"). Set, a volume's chunks are
	// stored in its org's store under it (orgstore.go); "" keeps every
	// volume's chunks under S3Prefix.
	VolRoot string
	// AccessSecret: the secret shared with the control plane (comma list:
	// first signs, any verifies), from which the credential key is derived
	// (package access). "" = no credential is checked. Set from
	// SFS_FILES_TOKEN, the file API's token.
	AccessSecret string

	LeaseTTL time.Duration // delegation lease TTL (default 10 s)
	Cool     time.Duration // no re-grant this long after a recall (default 30 s)

	// Scheduled history GC (gcsched.go): keep this much history (0 = off),
	// one pass per GCEvery (default 1 h) across all metads of the store.
	GCKeep, GCEvery time.Duration
	// tailPoll: the stream tailer's pause after a busy read; 0 is the
	// SFS_TAIL_POLL_US default. Tests set it per server, so a test never
	// writes a package variable a tailer goroutine is reading.
	tailPoll time.Duration

	// TLS (package sfstls, tls.go): TLSMode is Run's switch for the ops and
	// chunk ports (the file API's listener takes it from its caller), TLS
	// the server config and TLSCert its certificate (both nil when off).
	// PeerTLS: the pins an https:// Peer is verified against. TLSFiles: the file API listener's counters, shown in /stats.
	TLSMode  sfstls.Mode
	TLS      *tls.Config
	TLSCert  *x509.Certificate
	PeerTLS  *sfstls.Pins
	TLSFiles *sfstls.Stats
}

func DefaultConfig() Config {
	return Config{Listen: fmt.Sprintf("0.0.0.0:%d", wire2.OpsPort), HTTP: fmt.Sprintf("0.0.0.0:%d", wire2.HTTPPort),
		KV: "pg", Prefix: "sfs", Chunks: "/var/platinum/sharedfs/chunks", Fsync: true, Allow: DefaultAllow, SubQueue: 32 << 20}
}

type Server struct {
	orgw   orgWrites // per-org write budget (orgfair.go)
	cfg    Config
	kv     KV
	chunks *ChunkStore

	mu   sync.Mutex
	vols map[string]*Volume

	writers writerAdmit // admit.go

	lns     []net.Listener
	httpSrv *http.Server
	quit    chan struct{}
	conns   sync.Map

	stats   srvStats
	live    liveness     // lease fast lane + admission control (liveness.go)
	gcStats gcSchedStats // scheduled history GC (gcsched.go)

	trashCid string     // the reclaimer's client id (trash.go)
	trash    trashQueue // volumes with trash pending, to reclaim

	lbc lbCache // list blocks by name (chunklist.go)

	claims bool // writes claim the chunk rows they name (blobgc.go): the store stamps in commit order

	orgs  *orgStores // a chunk store per org, s.chunks the base one (orgstore.go)
	drops dropRuns   // drops this metad is running (drop.go)
	pay   payers     // which fork pays for a deleted volume (forkusage.go)
	views viewCache  // chunks forks share with their sources (forkusage.go)

	keys             *access.Keyring // nil: no credential checked (access.go)
	requireCred      bool            // -allow has "cred": a hello must carry one
	requireChunkCred bool            // -allow has "chunkcred": a chunk request must carry one (access.go chunkAccess)

	storeID string // the store's marker id (storeid.go), HelloOK.Store

	peerMu  sync.Mutex // peerTok, peerAt: this metad's credential on its peer (peerCred)
	peerTok string
	peerAt  time.Time

	tlsOps, tlsHTTP sfstls.Stats // Run's wrapped ports (tls.go)
}

func New(cfg Config, kv KV) (*Server, error) {
	if cfg.SubQueue <= 0 {
		cfg.SubQueue = 32 << 20
	}
	if cfg.Prefix == "" {
		cfg.Prefix = "sfs"
	}
	if err := checkPeerTLS(cfg); err != nil {
		return nil, err
	}
	cs, err := newChunkStore(cfg.Chunks, cfg.Fsync, cfg.Peer, cfg.PeerTLS)
	if err != nil {
		return nil, err
	}
	s := &Server{cfg: cfg, kv: kv, chunks: cs, vols: map[string]*Volume{}, quit: make(chan struct{}), trashCid: newTrashCid(),
		keys: access.NewKeyring(cfg.AccessSecret), requireCred: AllowRequiresCred(cfg.Allow), requireChunkCred: AllowRequiresChunkCred(cfg.Allow)}
	if (s.requireCred || s.requireChunkCred) && s.keys == nil {
		return nil, errors.New(`-allow "cred" or "chunkcred" needs the control plane's shared secret (SFS_FILES_TOKEN)`)
	}
	if s.keys != nil {
		cs.auth = s.peerCred // replica requests to the peer carry it (access.go)
	}
	_, s.claims = kv.(sweepStore)
	s.trash.s, s.trash.kick = s, make(chan struct{}, 1)
	s.stats.ops = map[string]*opStats{}
	s.live.init()
	s.orgw.srv = s
	go s.orgw.logLoop(s.quit)
	if cfg.S3Endpoint != "" {
		c, err := NewS3(cfg.S3Endpoint, cfg.S3Region, cfg.S3Bucket, cfg.S3Prefix, cfg.S3Access, cfg.S3Secret)
		if err != nil {
			return nil, err
		}
		if err := c.EnsureBucket(); err != nil {
			// S3 down at start is not fatal: uploads retry until it is back
			log.Printf("metad chunks: s3 bucket check failed (uploads will retry): %v", err)
		}
		if err := cs.EnableS3(c, cfg.Durability, cfg.CacheMax, s.quit); err != nil {
			return nil, err
		}
	} else if cfg.Durability == "s3" {
		return nil, errors.New("-durability s3 needs -s3-endpoint")
	}
	s.orgs = newOrgStores(cs, cfg.VolRoot)
	s.orgs.openExisting()
	// Run has refused a blank store already (CheckStore); here (tests) one
	// is marked as new
	if cfg.ReadOnlyStore {
		r, err := kv.Read(func(tx Tx) (any, error) { return readStoreMark(tx, cfg.Prefix) })
		if err != nil {
			return nil, fmt.Errorf("store marker: %w", err)
		}
		if m := r.(*storeMark); m != nil {
			s.storeID = m.ID
		}
	} else if s.storeID, _, err = openStore(kv, cfg.Prefix, true); err != nil {
		return nil, fmt.Errorf("store marker: %w", err)
	}
	return s, nil
}

func validVolName(n string) bool {
	if n == "" || len(n) > 128 {
		return false
	}
	for _, r := range n {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' || r == '.') {
			return false
		}
	}
	return true
}

func (s *Server) volume(name string, create bool) (*Volume, *wire2.Inode, error) {
	return s.volumeOpt(name, create, false)
}

func (s *Server) volumeOpt(name string, create, noHist bool) (*Volume, *wire2.Inode, error) {
	if !validVolName(name) {
		return nil, nil, errors.New("bad volume name")
	}
	// a deleted volume is never opened again (drop.go); one read per hello
	if gone, err := volumeDropped(s.kv, s.cfg.Prefix, name); err != nil {
		return nil, nil, fmt.Errorf("volume %s: %w", name, err)
	} else if gone {
		return nil, nil, fmt.Errorf("volume %s: %w", name, errVolumeDropped)
	}
	s.mu.Lock()
	v := s.vols[name]
	s.mu.Unlock()
	if v == nil {
		k, err := volKeys(s.kv, s.cfg.Prefix, name, create)
		if errors.Is(err, errNoVolume) {
			return nil, nil, fmt.Errorf("volume %s: %w", name, errNoVolume)
		} else if err != nil {
			return nil, nil, fmt.Errorf("volume %s: %w", name, err)
		}
		s.mu.Lock()
		if v = s.vols[name]; v == nil {
			v = &Volume{srv: s, name: name, k: k}
			s.vols[name] = v
		}
		s.mu.Unlock()
	}
	root, err := v.ensureOpt(create, noHist)
	if err != nil {
		return nil, nil, fmt.Errorf("volume %s: %w", name, err)
	}
	// its org, read here, outside any transaction: every chunk path of the
	// volume asks for it (volorg.go)
	if _, err := v.org(); err != nil {
		return nil, nil, fmt.Errorf("volume %s: org: %w", name, err)
	}
	return v, root, nil
}

func (s *Server) Serve(opsLn, httpLn net.Listener) {
	s.lns = append(s.lns, opsLn)
	go s.trashLoop()
	go s.gcLoop()
	go s.dropWatch()
	if cm, ok := s.kv.(clockMarker); ok {
		cm.StartClock(s.quit)
	}
	go func() {
		for {
			nc, err := opsLn.Accept()
			if err != nil {
				select {
				case <-s.quit:
					return
				default:
				}
				log.Printf("metad accept: %v", err)
				time.Sleep(50 * time.Millisecond)
				continue
			}
			s.conns.Store(nc, struct{}{})
			go func() {
				s.serveConn(nc)
				s.conns.Delete(nc)
			}()
		}
	}()
	if httpLn != nil {
		// a client that sends its headers or a chunk's body slowly holds a
		// connection (and the body's buffer) only so long; no ReadTimeout or
		// WriteTimeout: a usage, reach or changes answer may stream for long
		s.httpSrv = &http.Server{Handler: s.httpHandler(), ReadHeaderTimeout: httpHeaderTimeout, IdleTimeout: httpIdleTimeout}
		go s.httpSrv.Serve(httpLn)
	}
}

var (
	httpHeaderTimeout = 30 * time.Second
	httpIdleTimeout   = 2 * time.Minute
	// chunkBodyTimeout: the time a chunk PUT's or a missing check's body has
	// to arrive (a client gives up on a whole request after 120 s)
	chunkBodyTimeout = 2 * time.Minute
)

// bodyDeadline bounds the read of a request body. lift removes it once the
// body was read (a deadline left on the connection would fire in net/http's
// background read while the handler still works); after a failed read it
// stays, so the connection ends instead of waiting for the rest of a body
// that is not coming.
func bodyDeadline(w http.ResponseWriter) (lift func()) {
	rc := http.NewResponseController(w)
	rc.SetReadDeadline(time.Now().Add(chunkBodyTimeout))
	return func() { rc.SetReadDeadline(time.Time{}) }
}

func (s *Server) Close() {
	select {
	case <-s.quit:
		return
	default:
	}
	close(s.quit)
	for _, ln := range s.lns {
		ln.Close()
	}
	if s.httpSrv != nil {
		// Let a chunk PUT in flight finish its file before Close returns, so
		// nothing lands in the chunk dir after it (bounded: a stuck handler
		// is then cut off as before).
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		if s.httpSrv.Shutdown(ctx) != nil {
			s.httpSrv.Close()
		}
		cancel()
	}
	s.conns.Range(func(k, _ any) bool { k.(net.Conn).Close(); return true })
}

func Run(cfg Config) error {
	allow, err := ParseAllow(cfg.Allow)
	if err != nil {
		return err
	}
	kv, err := OpenKV(cfg.KV, cfg.KVArg)
	if err != nil {
		return err
	}
	if cfg.KV != "mem" { // the volatile store starts blank every time
		if cfg.Prefix == "" {
			cfg.Prefix = "sfs"
		}
		if _, err := CheckStore(kv, cfg.Prefix); err != nil {
			kv.Close()
			return err
		}
	}
	s, err := New(cfg, kv)
	if err != nil {
		return err
	}
	opsLn, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	httpLn, err := net.Listen("tcp", cfg.HTTP)
	if err != nil {
		return err
	}
	opsLn, httpLn = WrapAllow(opsLn, allow, "ops"), WrapAllow(httpLn, allow, "http")
	opsLn, httpLn = s.WrapTLS(opsLn, httpLn)
	accessMode := "off"
	if s.keys != nil {
		accessMode = "credential checked, uncredentialed admitted"
		if s.requireCred {
			accessMode = "credential required"
		}
	}
	log.Printf("metad listening ops=%s http=%s kv=%s prefix=%s store=%s chunks=%s fsync=%v durability=%s peer=%q allow=%q access=%q tls=%s",
		opsLn.Addr(), httpLn.Addr(), cfg.KV, cfg.Prefix, s.storeID, cfg.Chunks, cfg.Fsync, s.chunks.Durability(), cfg.Peer, cfg.Allow, accessMode, s.tlsDesc())
	s.Serve(opsLn, httpLn)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	got := <-sig
	log.Printf("metad shutdown on %v", got)
	s.Close()
	kv.Close()
	return nil
}

// ---- stats ----

type opStats struct {
	n, errs, retries atomic.Int64
	mu               sync.Mutex
	ring             [8192]int64
	ri               int
}

type srvStats struct {
	mu         sync.Mutex
	ops        map[string]*opStats
	overwrites atomic.Int64
	// delta chunks merge publishes computed (merge.go; premerge and attempts)
	mergedChunks atomic.Int64
	mergedInTxn  atomic.Int64 // of which inside a transaction (another writer changed the chunk after premerge)
	zeroClaims   atomic.Int64 // zero chunks stored (claimed) for files grown with no bytes (merge.go zeroChunk)
	// list blocks written (chunklist.go; counted per attempt)
	lbWritten, lbBytes atomic.Int64
	resyncs            atomic.Int64
	conns              atomic.Int64
	muxConns           atomic.Int64

	recalls, recallWaitUs, batchOps, kvRetries atomic.Int64
	recallTimeouts, recallShared, recallGone   atomic.Int64
	lockRecalls                                atomic.Int64 // locks and lock tests that recalled a lease over their file (dlocks)
	lateLocked                                 atomic.Int64 // publishes refused because their lock was gone (lockHeld)
	recallLat                                  tring        // requester's wait per recall
	groups, groupBatches                       atomic.Int64
	trashReclaimed, trashScans, trashClaims    atomic.Int64
	access                                     accessStats
	// every op answered and those answered EIO/EUNKNOWN: the error rate alerting reads
	opsTotal, eio atomic.Int64
	// hellos refused for another store, or a head below the client's (storeid.go)
	storeRefused atomic.Int64
}

func (s *srvStats) record(op string, d time.Duration, attempts, errno int) {
	s.mu.Lock()
	o := s.ops[op]
	if o == nil {
		o = &opStats{}
		s.ops[op] = o
	}
	s.mu.Unlock()
	o.n.Add(1)
	s.opsTotal.Add(1)
	if errno != 0 {
		o.errs.Add(1)
	}
	if errno == wire2.EIO || errno == wire2.EUNKNOWN {
		// metad's own failure (an op's ENOENT, EEXIST and the like is its caller's)
		s.eio.Add(1)
	}
	if attempts > 1 {
		o.retries.Add(int64(attempts - 1))
	}
	o.mu.Lock()
	o.ring[o.ri%len(o.ring)] = d.Microseconds()
	o.ri++
	o.mu.Unlock()
}

type OpStatsOut struct {
	N       int64 `json:"n"`
	Errs    int64 `json:"errs"`
	Retries int64 `json:"retries"`
	P50us   int64 `json:"p50_us"`
	P99us   int64 `json:"p99_us"`
	P999us  int64 `json:"p999_us"`
}

func (o *opStats) out() OpStatsOut {
	o.mu.Lock()
	n := o.ri
	if n > len(o.ring) {
		n = len(o.ring)
	}
	xs := append([]int64(nil), o.ring[:n]...)
	o.mu.Unlock()
	sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })
	r := OpStatsOut{N: o.n.Load(), Errs: o.errs.Load(), Retries: o.retries.Load()}
	if n > 0 {
		r.P50us, r.P99us, r.P999us = xs[n/2], xs[n*99/100], xs[n*999/1000]
	}
	return r
}

func (s *Server) Stats() map[string]any {
	ops := map[string]OpStatsOut{}
	s.stats.mu.Lock()
	for k, o := range s.stats.ops {
		ops[k] = o.out()
	}
	s.stats.mu.Unlock()
	vols := map[string]any{}
	s.mu.Lock()
	for n, v := range s.vols {
		vs := map[string]any{}
		if t := v.tail.Load(); t != nil {
			t.mu.Lock()
			var q, mx int64
			for c := range t.subs {
				l := c.lag.Load()
				q += l
				if l > mx {
					mx = l
				}
			}
			vs["subscribers"], vs["queue_bytes"], vs["max_lag_bytes"] = len(t.subs), q, mx
			vs["ring_bytes"], vs["head"] = t.retBytes, stampHex(t.cursor)
			t.mu.Unlock()
			vs["tail_reads"], vs["events"] = t.reads.Load(), t.events.Load()
		}
		vols[n] = vs
	}
	s.mu.Unlock()
	cs := s.orgs
	out := map[string]any{
		"ops": ops, "volumes": vols, "overwrites": s.stats.overwrites.Load(), "merged_chunks": s.stats.mergedChunks.Load(), "merged_in_txn": s.stats.mergedInTxn.Load(), "zero_claims": s.stats.zeroClaims.Load(), "lb_written": s.stats.lbWritten.Load(), "lb_bytes": s.stats.lbBytes.Load(), "resyncs": s.stats.resyncs.Load(),
		"conns": s.stats.conns.Load(), "mux_conns": s.stats.muxConns.Load(), "durability": s.chunks.Durability(),
		"recalls": s.stats.recalls.Load(), "recall_wait_us_total": s.stats.recallWaitUs.Load(), "recall_timeouts": s.stats.recallTimeouts.Load(), "recalls_shared": s.stats.recallShared.Load(), "recalls_gone": s.stats.recallGone.Load(), "lock_recalls": s.stats.lockRecalls.Load(), "late_locked": s.stats.lateLocked.Load(), "recall_wait": s.stats.recallLat.pcts(), "reads": readStatsOut(), "batch_ops": s.stats.batchOps.Load(), "kv_retries": s.stats.kvRetries.Load(), "trash_reclaimed": s.stats.trashReclaimed.Load(), "trash_scans": s.stats.trashScans.Load(), "trash_claims": s.stats.trashClaims.Load(),
		"groups": s.stats.groups.Load(), "group_batches": s.stats.groupBatches.Load(), "group_halvings": groupHalvings.Load(),
		"shared_groups": sharedGroups.Load(), "shared_group_ops": sharedGroupOps.Load(),
		"hot_groups": hotGroups.Load(), "hot_ops": hotOps.Load(), "hot_shed": hotShed.Load(), "hot_fallback": hotFallback.Load(), "hot_fastfail": hotFastFail.Load(), "hot_parked": hotParked.Load(),
		"chunks": cs.Stats(), "put_admit": putAdmit.stats(), "fresh_full": freshFull.Load(), "fresh_bytes": freshTotal.Load(), "s3_put_slots_busy": len(s3PutSlot), "txn": txStats.out(), "live": s.live.out(), "org_writes": s.orgw.out(), "gc": s.gcStats.out(),
		"access":    s.stats.access.out(),
		"ops_total": s.stats.opsTotal.Load(), "eio": s.stats.eio.Load(),
		"store_refused": s.stats.storeRefused.Load(),
		"tls":           s.tlsOut(),
	}
	if _, ok := s.kv.(*pgKV); ok {
		out["pg"] = PgStats()
	}
	return out
}

// ---- HTTP ----

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// orgStore is the chunk store a chunk request names (?o=<org>; none: the
// base store), or answers 400.
func (s *Server) orgStore(w http.ResponseWriter, r *http.Request) (*ChunkStore, bool) {
	cs, err := s.orgs.For(r.URL.Query().Get("o"))
	if err != nil {
		http.Error(w, err.Error(), 400)
		return nil, false
	}
	return cs, true
}

func (s *Server) httpHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		lift := bodyDeadline(w) // also bounds the discard of a refused request's body
		sha := r.PathValue("sha")
		if !validSha(sha) {
			http.Error(w, "bad sha", 400)
			return
		}
		if !s.chunkAccess(w, r) {
			return
		}
		replica, ok := s.chunkPutAccess(w, r)
		if !ok {
			return
		}
		cs, ok := s.orgStore(w, r)
		if !ok {
			return
		}
		var ps *peerStream
		if !replica {
			// room for its body before it is read (admitput.go)
			n := r.ContentLength
			if n < 0 || n > dedupe.MaxStored {
				n = dedupe.MaxStored
			}
			if !putAdmit.acquire(r.Context(), n, putAdmitWait) {
				http.Error(w, "chunk store busy: too many PUTs in flight", 503)
				return
			}
			defer putAdmit.release(n)
			// the peer's copy streams beside this one (pair.go)
			ps = cs.startPeerStream(sha, r)
			defer ps.stop()
		}
		// counted from here, its body still arriving: an upload batch
		// waits for it rather than leaving without it (packer.go)
		arrived := func() {}
		if !replica {
			arrived = cs.arrival()
		}
		defer arrived()
		var b []byte
		var err error
		if ps != nil {
			b, err = ps.sb.readFrom(r.Body)
		} else {
			b, err = readChunkBody(r)
		}
		if err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		lift()
		hdr := r.Header
		delta := r.Header.Get(wire2.DeltaBaseHeader) != ""
		var dlo, dhi int64
		if delta {
			_, dlo, dhi, _ = wire2.DeltaExtent(b)
			// ranges over a chunk this store holds (delta.go): 409 =
			// send the whole chunk
			raw, err := cs.applyDelta(r.Header.Get(wire2.DeltaBaseHeader), b)
			if err != nil {
				cs.deltaRefused.Add(1)
				http.Error(w, "delta: "+err.Error(), http.StatusConflict)
				return
			}
			b = dedupe.Encode(raw)
			hdr = hdr.Clone()
			hdr.Set("X-Sfs-Codec", "1") // b is its stored form
		}
		var fc *freshChunk
		if b, fc, err = acceptChunk(sha, b, hdr); err != nil {
			if delta {
				cs.deltaRefused.Add(1)
				http.Error(w, "delta: "+err.Error(), http.StatusConflict)
				return
			}
			http.Error(w, err.Error(), 400)
			return
		}
		if delta {
			cs.deltas.Add(1)
			fc.base, fc.lo, fc.hi = r.Header.Get(wire2.DeltaBaseHeader), int(dlo), int(dhi)
		}
		if h := testPutHold.Load(); h != nil {
			(*h)(sha)
		}
		if replica {
			err = cs.putLocalD(sha, b, false, false, fc, cs.pairDefers(false))
			w.Header().Set("X-Sfs-Durability", "node")
			if err == nil && fc != nil && r.Header.Get("X-Sfs-Replica") == replicaStream {
				cs.noteRaw(sha, fc.raw) // the base of the next delta streamed here
			}
		} else {
			var solo bool
			solo, err = cs.putReplicatedM(sha, b, false, fc, arrived, ps)
			if solo {
				w.Header().Set("X-Sfs-Durability", "s3") // its peer down (peerdown.go)
			} else {
				w.Header().Set("X-Sfs-Durability", cs.Durability())
			}
			if err == nil && fc != nil {
				cs.noteRaw(sha, fc.raw) // the base of this file's next delta
			}
			if err == nil {
				cs.noteAcked(sha) // a batch waiting for it may commit (chunkwait.go)
			}
		}
		if errors.Is(err, ErrDiskLow) {
			http.Error(w, err.Error(), http.StatusInsufficientStorage)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.WriteHeader(200)
	})
	mux.HandleFunc("GET /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		sha := r.PathValue("sha")
		if !validSha(sha) { // before any tier: a short one panicked in the S3 fetch
			http.Error(w, "bad sha", 400)
			return
		}
		if !s.chunkAccess(w, r) {
			return
		}
		cs, ok := s.orgStore(w, r)
		if !ok {
			return
		}
		var b []byte
		var err error
		local := r.URL.Query().Get("local") != ""
		if !local {
			cs.noteFetch(sha) // read-ahead along the file (fileahead.go)
		}
		b, err = s.getChunkAny(cs, r.URL.Query().Get("o"), sha, local, s.legacyBlobOK(r))
		if errors.Is(err, ErrNotFound) {
			http.Error(w, "not found", 404)
			return
		}
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", fmt.Sprint(len(b)))
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		w.Write(b)
	})
	mux.HandleFunc("HEAD /chunk/{sha}", func(w http.ResponseWriter, r *http.Request) {
		if !validSha(r.PathValue("sha")) {
			http.Error(w, "bad sha", 400)
			return
		}
		if !s.chunkAccess(w, r) {
			return
		}
		cs, ok := s.orgStore(w, r)
		if !ok {
			return
		}
		if !cs.Has(r.PathValue("sha")) {
			w.WriteHeader(404)
			return
		}
		w.WriteHeader(200)
	})
	mux.HandleFunc("POST /chunks/missing", func(w http.ResponseWriter, r *http.Request) {
		lift := bodyDeadline(w)
		if !s.chunkAccess(w, r) {
			return
		}
		var shas []string
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<20)).Decode(&shas); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		lift()
		cs, ok := s.orgStore(w, r)
		if !ok {
			return
		}
		missing, err := cs.Missing(shas)
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		writeJSON(w, missing)
	})
	// the peer's question: which of these chunks this node has in S3, or
	// is still uploading (pair.go)
	mux.HandleFunc("POST /chunks/uploaded", func(w http.ResponseWriter, r *http.Request) {
		lift := bodyDeadline(w)
		if !s.chunkAccess(w, r) {
			return
		}
		var q pairQuery
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&q); err != nil {
			http.Error(w, err.Error(), 400)
			return
		}
		lift()
		cs, ok := s.orgStore(w, r)
		if !ok {
			return
		}
		writeJSON(w, cs.UploadState(q))
	})
	mux.HandleFunc("GET /chunks/s3status", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, s.orgs.S3Status(1000))
	})
	mux.HandleFunc("POST /cache/drop", func(w http.ResponseWriter, r *http.Request) {
		if ip, _, _ := net.SplitHostPort(r.RemoteAddr); ip != "127.0.0.1" && ip != "::1" {
			http.Error(w, "loopback only", 403)
			return
		}
		writeJSON(w, map[string]int{"evicted": s.orgs.DropCache(r.URL.Query().Get("recipes") != "")})
	})
	// profiling, loopback only
	loop := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if ip, _, _ := net.SplitHostPort(r.RemoteAddr); ip != "127.0.0.1" && ip != "::1" {
				http.Error(w, "loopback only", 403)
				return
			}
			h(w, r)
		}
	}
	// per-schema-tag KV traffic and where each tag and each shard of a
	// volume lives (?vol=name): tracing a hot storage team to its keys
	mux.HandleFunc("/keymap", loop(func(w http.ResponseWriter, r *http.Request) {
		out := map[string]any{"tags": keyTagsOut()}
		if l, ok := s.kv.(locator); ok {
			loc := map[string]any{}
			for t, k := range keyTagSamples() {
				a, err := l.Locate(k)
				if err != nil {
					loc[t] = err.Error()
					continue
				}
				loc[t] = a
			}
			out["tag_servers"] = loc
			if vol := r.URL.Query().Get("vol"); vol != "" {
				b, e := existingKeys(s.kv, s.cfg.Prefix, vol).all()
				bs, err := l.Shards(b, e)
				var shards []map[string]any
				for _, x := range append([][]byte{b}, bs...) {
					a, _ := l.Locate(x)
					shards = append(shards, map[string]any{"begin": fmt.Sprintf("%q", x), "tag": keyTag(x), "servers": a})
				}
				out["shards"], out["shards_err"] = shards, fmt.Sprint(err)
				// the shard holding the end of each tag's range: where
				// keys above every existing one (new inodes) land
				tails := map[string]any{}
				for t := range keyTagsOut() {
					if len(t) > 4 && t[:4] == "log/" || t == "?" {
						continue
					}
					a, _ := l.Locate(cat(existingKeys(s.kv, s.cfg.Prefix, vol).p, pack(t), []byte{0xff}))
					tails[t] = a
				}
				out["tag_tail_servers"] = tails
			}
		}
		writeJSON(w, out)
	}))
	mux.HandleFunc("/debug/pprof/", loop(pprof.Index))
	mux.HandleFunc("/debug/pprof/cmdline", loop(pprof.Cmdline))
	mux.HandleFunc("/debug/pprof/profile", loop(pprof.Profile))
	mux.HandleFunc("/debug/pprof/symbol", loop(pprof.Symbol))
	mux.HandleFunc("/debug/pprof/trace", loop(pprof.Trace))
	s.usageHTTP(mux)
	s.dropHTTP(mux)
	// counters for any allowed source (alerting reads them from the private
	// network); the per-volume section names every tenant's volumes, so
	// only this host sees it
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		st := s.Stats()
		if !fromThisHost(r) {
			delete(st, "volumes")
		}
		writeJSON(w, st)
	})
	return mux
}
