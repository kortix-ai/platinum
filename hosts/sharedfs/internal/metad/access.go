package metad

// Per-volume access control: the credential the control plane issues
// (package access) scopes a session to one host, one volume and a mode.
//
//   - checked once per session, at hello, and again at each in-band refresh
//     (FCred); never per op. An op on a read-only session costs one atomic
//     load and, only there, a switch on the op.
//   - a session is bound to the hello's volume (conn.v), so "refuse any op on
//     a volume the session is not scoped to" is the hello check, plus the two
//     ops that name a second volume (fork, land), which a session with a
//     one-volume credential may not send.
//   - a fork credential (access.Claims.Fork: Src read, Vol written) admits a
//     session on either of its volumes for the reads and the one op between
//     them: a fork on a session of Src into Vol, a land on a session of Vol
//     from Src. Nothing else (no write of the session's own volume).
//   - the session ends when its credential expires without a refresh: the
//     host-agent stops renewing once the last attachment of the volume left
//     the host, so a host keeps a volume at most one credential lifetime
//     after the control plane stopped vouching for it.
//
// Rollout (one release accepting both): with no key (SFS_FILES_TOKEN unset)
// nothing is checked. With a key, a credential that is presented must be
// valid, and a hello without one is still admitted (counted in /stats
// access.uncredentialed; access.uncredentialed_live is how many such
// sessions are open now) unless -allow carries "cred", which refuses it.
// uncredentialed_live at 0 on every metad is the gate for adding "cred".

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type accessStats struct {
	credentialed, uncredentialed, refused, refreshed, expired atomic.Int64
	uncredLive                                                atomic.Int64 // open sessions admitted without a credential
	logged                                                    sync.Map     // client id -> struct{}: uncredentialed hello logged once
	// chunk HTTP requests (chunkAccess)
	chunkCred, chunkUncred, chunkBadCred, chunkRefused atomic.Int64
	chunkLogged                                        sync.Map // remote ip -> struct{}: logged once
}

func (a *accessStats) out() map[string]int64 {
	return map[string]int64{"credentialed": a.credentialed.Load(), "uncredentialed": a.uncredentialed.Load(),
		"refused": a.refused.Load(), "refreshed": a.refreshed.Load(), "expired": a.expired.Load(),
		"uncredentialed_live":  a.uncredLive.Load(),
		"chunk_credentialed":   a.chunkCred.Load(),
		"chunk_uncredentialed": a.chunkUncred.Load(), "chunk_bad_credential": a.chunkBadCred.Load(),
		"chunk_refused": a.chunkRefused.Load()}
}

// connAccess: a session's scope (zero = unscoped: no key, or an
// uncredentialed hello during the rollout).
type connAccess struct {
	ro     atomic.Bool // read-only scope: the reader refuses mutations
	fork   atomic.Bool // a fork credential: reads, and the fork or land it names
	uncred atomic.Bool // admitted without a credential (counted live until close)
	mu     sync.Mutex
	has    bool
	cl     access.Claims
	timer  *time.Timer
}

var errCredRequired = errors.New("access: a credential is required")

// checkHello authorizes a hello against its credential.
func (c *conn) checkHello(h *wire2.Hello) error {
	s := c.srv
	if s.keys == nil {
		return nil
	}
	if h.Cred == "" {
		if s.requireCred {
			s.stats.access.refused.Add(1)
			return errCredRequired
		}
		s.stats.access.uncredentialed.Add(1)
		s.stats.access.uncredLive.Add(1)
		c.acc.uncred.Store(true) // conn.close takes it off the live count
		if _, seen := s.stats.access.logged.LoadOrStore(h.ClientID, struct{}{}); !seen {
			log.Printf("metad access: uncredentialed hello client=%s vol=%s remote=%s (admitted: -allow has no \"cred\")", h.ClientID, h.Volume, c.nc.RemoteAddr())
		}
		return nil
	}
	cl, err := c.verify(h.Cred, h.Volume, h.ClientID)
	if err != nil {
		s.stats.access.refused.Add(1)
		return err
	}
	if cl.ReadOnly() || (cl.Fork() && h.Volume != cl.Src) {
		// a read-only scope never creates the volume, nor does a land. A
		// fork's source may be created (empty, like any volume never
		// written): a fork of it is of an empty root
		h.Create = false
	}
	c.acc.mu.Lock()
	c.acc.has, c.acc.cl = true, cl
	c.acc.mu.Unlock()
	c.acc.ro.Store(cl.ReadOnly())
	c.acc.fork.Store(cl.Fork())
	s.stats.access.credentialed.Add(1)
	return nil
}

func (c *conn) verify(tok, vol, cid string) (access.Claims, error) {
	cl, err := c.srv.keys.Verify(tok, time.Now())
	if err != nil {
		return cl, fmt.Errorf("access: %w", err)
	}
	if cl.Vol != vol && (!cl.Fork() || cl.Src != vol) {
		return cl, fmt.Errorf("access: the credential is for another volume")
	}
	if !access.HostOf(cid, cl.Host) {
		return cl, fmt.Errorf("access: the credential is for another host")
	}
	return cl, nil
}

// accessOK is the scope HelloOK reports (nil = unscoped), and arms the
// expiry of a scoped session.
func (c *conn) accessOK() *wire2.Access {
	c.acc.mu.Lock()
	defer c.acc.mu.Unlock()
	if !c.acc.has {
		return nil
	}
	c.armLocked()
	return &wire2.Access{Mode: c.sessionMode(), Exp: c.acc.cl.Exp, Nonce: c.acc.cl.Nonce}
}

// sessionMode (acc.mu held): the mode on the session's own volume; a fork
// credential only reads it (its one write is the fork or land itself).
func (c *conn) sessionMode() string {
	if c.acc.cl.Fork() {
		return access.RO
	}
	return c.acc.cl.Mode
}

// armLocked (acc.mu held) ends the session at its credential's expiry.
func (c *conn) armLocked() {
	d := time.Until(c.acc.cl.Expires())
	if c.acc.timer == nil {
		c.acc.timer = time.AfterFunc(d, c.expire)
		return
	}
	c.acc.timer.Reset(d)
}

func (c *conn) expire() {
	c.acc.mu.Lock()
	late := time.Now().Unix() >= c.acc.cl.Exp
	c.acc.mu.Unlock()
	if !late { // refreshed meanwhile; the timer was reset
		return
	}
	c.srv.stats.access.expired.Add(1)
	log.Printf("metad access: credential expired client=%s vol=%s: session closed", c.hello.ClientID, c.hello.Volume)
	c.mu.Lock()
	c.fatal = access.ErrExpired.Error()
	c.mu.Unlock()
	c.wake()                               // the writer sends the error and closes
	time.AfterFunc(5*time.Second, c.close) // or a stuck writer is cut off
}

func (c *conn) stopAccess() {
	c.acc.mu.Lock()
	if c.acc.timer != nil {
		c.acc.timer.Stop()
	}
	c.acc.mu.Unlock()
}

// refresh applies an FCred frame: a newer credential of the same host and
// volume. Refused (the session is closed) for anything else, including an
// older credential replayed onto the session.
func (c *conn) refresh(js []byte) error {
	var m wire2.Cred
	if err := json.Unmarshal(js, &m); err != nil {
		return err
	}
	c.acc.mu.Lock()
	has, cur := c.acc.has, c.acc.cl
	c.acc.mu.Unlock()
	if !has || c.srv.keys == nil {
		return errors.New("access: refresh on a session without a credential")
	}
	cl, err := c.verify(m.Cred, c.hello.Volume, c.hello.ClientID)
	if err != nil {
		c.srv.stats.access.refused.Add(1)
		return err
	}
	if !access.Newer(cur, cl) {
		c.srv.stats.access.refused.Add(1)
		return errors.New("access: the credential is older than the session's")
	}
	c.acc.mu.Lock()
	c.acc.cl = cl
	c.armLocked()
	mode := c.sessionMode()
	c.acc.mu.Unlock()
	c.acc.ro.Store(cl.ReadOnly())
	c.srv.stats.access.refreshed.Add(1)
	c.mu.Lock()
	c.credAcks = append(c.credAcks, wire2.Access{Mode: mode, Exp: cl.Exp, Nonce: cl.Nonce})
	c.mu.Unlock()
	c.wake()
	return nil
}

// refuseOp: the errno a scoped session gets for op (naming the second
// volume name2) instead of running it (0 = run it). The common case
// (read/write scope, any op but fork/land) is two atomic loads.
func (c *conn) refuseOp(op, name2, lockType string) (int, string) {
	if c.acc.fork.Load() {
		return c.refuseForkOp(op, name2, lockType)
	}
	if c.acc.ro.Load() && !readOnlyOp(op, lockType) {
		return wire2.EROFS, "the session's credential is read-only"
	}
	if op == wire2.OFork || op == wire2.OLand {
		c.acc.mu.Lock()
		has := c.acc.has
		c.acc.mu.Unlock()
		if has {
			return wire2.EACCES, "the session's credential covers one volume only"
		}
	}
	return 0, ""
}

// refuseForkOp: refuseOp for a session of a fork credential: the reads, and
// the fork (on its source, into its target) or the land (on its target, of
// its source) it names. No other volume, no other write.
func (c *conn) refuseForkOp(op, name2, lockType string) (int, string) {
	if readOnlyOp(op, lockType) {
		return 0, ""
	}
	c.acc.mu.Lock()
	cl := c.acc.cl
	c.acc.mu.Unlock()
	vol := c.hello.Volume
	switch {
	case op == wire2.OFork && vol == cl.Src && name2 == cl.Vol:
		return 0, ""
	case op == wire2.OLand && vol == cl.Vol && name2 == cl.Src:
		return 0, ""
	case op == wire2.OFork || op == wire2.OLand:
		return wire2.EACCES, "the session's credential does not cover that volume"
	}
	return wire2.EACCES, "the session's credential covers only the fork between its two volumes"
}

// refuseSession: the errno a mux (hostd) connection gets for a request it
// sends as guest session scid (0 = run it). A hostd carries the clients of
// its own host: with a credential, the session's client id must be of the
// credential's host, as a hello's must (verify), or one host could act as
// another host's client: release or break its leases, renew them, unlock
// its locks. Without a credential nothing is scoped (any client id may say
// hello directly).
func (c *conn) refuseSession(scid string) (int, string) {
	c.acc.mu.Lock()
	has, host := c.acc.has, c.acc.cl.Host
	c.acc.mu.Unlock()
	if has && !access.HostOf(scid, host) {
		c.srv.stats.access.refused.Add(1)
		return wire2.EACCES, "the session's credential is for another host"
	}
	return 0, ""
}

// readOnlyOp: an op a read-only scope may send.
func readOnlyOp(op, lockType string) bool {
	if op == wire2.OLock && lockType == wire2.LockWrite {
		return false
	}
	switch op {
	case wire2.OLookup, wire2.OGetattr, wire2.OReaddir, wire2.OGetChunks, wire2.OStatfs, wire2.OGetxattrs,
		wire2.OPing, wire2.OVersions, wire2.OSnapshots, wire2.ORenew, wire2.OUnlease, wire2.OLock, wire2.OUnlock:
		return true
	}
	return false
}

// Chunk HTTP (:7601). A client sends its credential (the one its hello
// carried, as renewed) in wire2.AccessHeader on every chunk request:
//
//   - one that verifies scopes the request to its org: ?o= naming another
//     org's store is refused (403). No org (the base store, which every
//     org's store reads through anyway) is allowed. A credential that names
//     no org (the file API's own, or from a control plane that predates
//     orgs) and a peer metad's (peerCred) may name any.
//   - none, or one that does not verify (expired in a long control-plane
//     outage): served and counted, chunk_uncredentialed and
//     chunk_bad_credential in /stats access, unless -allow has "chunkcred",
//     which refuses them (401). Both counters standing still on every
//     metad, with every host's client on a build that sends it, is the gate
//     for adding "chunkcred" (and every metad of a -peer pair upgraded: a
//     metad's replica requests carry peerCred).
//   - requests from metad's own host need none (the file API next to it,
//     operator tools): only other hosts' are counted or refused.
//   - no key (SFS_FILES_TOKEN unset): nothing is checked, as on the ops port.

// peerVol: the volume a metad's credential for its peer's chunk port names.
// Never a volume's name (validVolName refuses it), so no credential issued
// for a volume is one.
const peerVol = "*"

const peerCredTTL = 10 * time.Minute

// peerCred: this metad's credential on its peer's chunk port ("" with no key).
func (s *Server) peerCred() string {
	if s.keys == nil {
		return ""
	}
	s.peerMu.Lock()
	defer s.peerMu.Unlock()
	if s.peerTok == "" || time.Since(s.peerAt) > peerCredTTL/2 {
		s.peerTok, s.peerAt = s.keys.Mint("metad", peerVol, access.RW, peerCredTTL), time.Now()
	}
	return s.peerTok
}

// chunkAccess authorizes a chunk request; a refused one is answered here.
func (s *Server) chunkAccess(w http.ResponseWriter, r *http.Request) bool {
	if s.keys == nil {
		return true
	}
	st := &s.stats.access
	tok := r.Header.Get(wire2.AccessHeader)
	if tok == "" && fromThisHost(r) {
		return true
	}
	why := "no credential"
	if tok != "" {
		cl, err := s.keys.Verify(tok, time.Now())
		if err == nil {
			if o := r.URL.Query().Get("o"); cl.Vol != peerVol && cl.Org != "" && o != "" && o != cl.Org {
				st.chunkRefused.Add(1)
				http.Error(w, "access: the credential is for another org", http.StatusForbidden)
				return false
			}
			st.chunkCred.Add(1)
			return true
		}
		why = "credential refused: " + err.Error()
	}
	if s.requireChunkCred {
		st.chunkRefused.Add(1)
		http.Error(w, "access: "+why, http.StatusUnauthorized)
		return false
	}
	if tok == "" {
		st.chunkUncred.Add(1)
	} else {
		st.chunkBadCred.Add(1)
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if _, seen := st.chunkLogged.LoadOrStore(ip, struct{}{}); !seen {
		log.Printf("metad access: chunk request %s %s from %s: %s (served: -allow has no \"chunkcred\")", r.Method, r.URL.Path, r.RemoteAddr, why)
	}
	return true
}

// chunkPutAccess: what a chunk PUT chunkAccess admitted must also meet; a
// refused one is answered here. replica: the PUT is a peer metad's replica
// copy (X-Sfs-Replica: stored as sent, with no admission and no copy on to
// the peer), which only a request carrying peerCred may claim to be. A
// credential that verifies must be one that writes (a read-only one is
// refused) and, naming an org, must name its store: the base store (no ?o=)
// takes no org's chunks. A request admitted with no verified credential
// (the rollout, see chunkAccess) is checked no further. With no key nothing
// is checked.
func (s *Server) chunkPutAccess(w http.ResponseWriter, r *http.Request) (replica, ok bool) {
	replica = r.Header.Get("X-Sfs-Replica") != ""
	if s.keys == nil {
		return replica, true
	}
	var cl access.Claims
	verified := false
	if tok := r.Header.Get(wire2.AccessHeader); tok != "" {
		if c, err := s.keys.Verify(tok, time.Now()); err == nil {
			cl, verified = c, true
		}
	}
	why := ""
	switch {
	case replica && (!verified || cl.Vol != peerVol):
		why = "a replica PUT carries the peer credential"
	case !verified || cl.Vol == peerVol:
	case cl.ReadOnly() || cl.Fork():
		why = "the credential is read-only"
	case cl.Org != "" && r.URL.Query().Get("o") == "":
		why = "the credential's org has its own store (?o=)"
	}
	if why != "" {
		s.stats.access.chunkRefused.Add(1)
		http.Error(w, "access: "+why, http.StatusForbidden)
		return false, false
	}
	return replica, true
}

// legacyBlobOK: a chunk GET (already admitted by chunkAccess) may be served
// a small file's legacy blob row (smallfiles.go blobKey), which carries no
// org: only a caller proven a member of the org the request names may
// have it. That is metad's own host (the file API, which checks the
// volume itself), a peer metad, or a credential of that same org (an org
// credential on the base store, or one naming no org, proves nothing). A
// request admitted without a verified credential during the rollout gets
// its org's own blob rows, never the legacy ones. With no key nothing is
// checked, as everywhere.
func (s *Server) legacyBlobOK(r *http.Request) bool {
	if s.keys == nil {
		return true
	}
	tok := r.Header.Get(wire2.AccessHeader)
	if tok == "" {
		return fromThisHost(r)
	}
	cl, err := s.keys.Verify(tok, time.Now())
	if err != nil {
		return false
	}
	return cl.Vol == peerVol || (cl.Org != "" && cl.Org == r.URL.Query().Get("o"))
}

// writeCredAcks writes queued FCredOK frames (writer goroutine).
func writeCredAcks(bw io.Writer, acks []wire2.Access) error {
	for _, a := range acks {
		if err := wire.WriteFrame(bw, wire2.FCredOK, a); err != nil {
			return err
		}
	}
	return nil
}
