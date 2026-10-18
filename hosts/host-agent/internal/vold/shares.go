//go:build linux

package vold

// Node shares are served from the volume daemon (docs/internal/volume-node-share.md,
// "Serving from vold"). The nodefs Hub, every sandbox's share socket and the
// set of attachments each socket may mount live here, not in host-agent:
// this process outlives host-agent restarts (KillMode=process, its own
// session), so a guest relay's connection, its session (nodes, open files,
// locks, reply cache) and the writer behind it carry on through an agent
// restart without noticing it.
//
// Host-agent stays the authority. It keeps the share registry
// (vol-shares.json), pushes the grants of every socket whenever the registry
// changes (SetGrants replaces them all), and asks for each socket to listen,
// stop, or end sessions. A daemon that starts (a build handoff, a crash)
// holds none of that: host-agent pushes it again and remounts the guests,
// whose sessions went with the old daemon.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
)

// ShareGrant is one attachment a share socket's guest may mount.
type ShareGrant struct {
	ID       string `json:"id"`
	Root     string `json:"root"`
	Subdir   string `json:"subdir,omitempty"`
	ReadOnly bool   `json:"readOnly,omitempty"`
}

// ShareCloseReq ends sessions: those of one socket (Peer), of one
// attachment of a socket (Peer and Attachment), or served from Root.
type ShareCloseReq struct {
	Peer       string `json:"peer,omitempty"`
	Attachment string `json:"attachment,omitempty"`
	Root       string `json:"root,omitempty"`
	WaitMs     int64  `json:"waitMs,omitempty"`
}

// ShareStatus is what the daemon serves.
type ShareStatus struct {
	Sessions  int      `json:"sessions"`
	Listening []string `json:"listening"`
	Peers     int      `json:"peers"`
}

// shareSocketPrefix is the name every share socket starts with
// (<jail>/vsock.sock_<port>, where Cloud Hypervisor forwards a guest's vsock
// port): a listen request for anything else is refused.
const shareSocketPrefix = "vsock.sock_"

// Shares serves node shares: one nodefs Hub and one listener per share
// socket. The socket path is the peer label (a guest's identity), and a
// guest may mount exactly the grants of the socket it arrived on.
type Shares struct {
	hub *nodefs.Hub

	mu        sync.Mutex
	grants    map[string][]ShareGrant
	listeners map[string]net.Listener
	// feed is where what guests change goes (Observe), nil while nothing
	// listens.
	feed *shareFeed
}

// NewShares returns a Shares with nothing granted. cfg.Authorize is ignored.
func NewShares(cfg nodefs.Config) *Shares {
	s := &Shares{grants: map[string][]ShareGrant{}, listeners: map[string]net.Listener{}}
	cfg.Authorize = s.authorize
	s.hub = nodefs.NewHub(cfg)
	s.hub.SetObserver(shareObserver{s})
	return s
}

func (s *Shares) authorize(peer string) ([]nodefs.Attachment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	gs := s.grants[peer]
	out := make([]nodefs.Attachment, 0, len(gs))
	for _, g := range gs {
		out = append(out, nodefs.Attachment{ID: g.ID, Options: nodefs.Options{Root: g.Root, Subdir: g.Subdir, ReadOnly: g.ReadOnly}})
	}
	return out, nil
}

func validShareSocket(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || !strings.HasPrefix(filepath.Base(path), shareSocketPrefix) {
		return fmt.Errorf("vold shares: %q is not a share socket path", path)
	}
	return nil
}

// SetGrants replaces every socket's grants. A grant taken away ends no
// session by itself (the caller ends them), but a session cannot resume
// without it, and a socket left with no grant stops listening.
func (s *Shares) SetGrants(all map[string][]ShareGrant) error {
	next := make(map[string][]ShareGrant, len(all))
	for peer, gs := range all {
		if err := validShareSocket(peer); err != nil {
			return err
		}
		for _, g := range gs {
			if g.ID == "" || !filepath.IsAbs(g.Root) {
				return fmt.Errorf("vold shares: grant %q of %s needs an id and an absolute root", g.ID, peer)
			}
		}
		if len(gs) > 0 {
			next[peer] = append([]ShareGrant(nil), gs...)
		}
	}
	s.mu.Lock()
	s.grants = next
	var stop []string
	for peer := range s.listeners {
		if len(next[peer]) == 0 {
			stop = append(stop, peer)
		}
	}
	s.mu.Unlock()
	for _, peer := range stop {
		s.Unlisten(peer)
	}
	return nil
}

// Listen makes sure the socket is served. A socket already served whose file
// is still there is kept as it is (its connections are never touched); one
// whose file went (a jail recreated under it) is served anew. A socket with
// no grant is not served.
func (s *Shares) Listen(path string) error {
	if err := validShareSocket(path); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.grants[path]) == 0 {
		return nil
	}
	if ln := s.listeners[path]; ln != nil {
		if _, err := os.Stat(path); err == nil {
			return nil
		}
		ln.Close()
		delete(s.listeners, path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("vold shares: socket dir: %w", err)
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return fmt.Errorf("vold shares: listen %s: %w", path, err)
	}
	// Removing the file is ours to do (Unlisten), not the listener's: a
	// socket file a newer listener bound at the same path must survive the
	// old one's close.
	if ul, ok := ln.(*net.UnixListener); ok {
		ul.SetUnlinkOnClose(false)
	}
	// Cloud Hypervisor connects as root; nothing else on the host needs it.
	_ = os.Chmod(path, 0o600)
	s.listeners[path] = ln
	go func() {
		if err := s.hub.Serve(ln, path); err != nil && !errors.Is(err, net.ErrClosed) {
			log.Printf("[vold] share socket %s: %v", path, err)
		}
	}()
	return nil
}

// Unlisten stops serving the socket (its VM is down). Its sessions stay: a
// memory resume on this host resumes them.
func (s *Shares) Unlisten(path string) {
	s.mu.Lock()
	ln := s.listeners[path]
	delete(s.listeners, path)
	s.mu.Unlock()
	if ln != nil {
		ln.Close()
		_ = os.Remove(path)
	}
}

// End ends the sessions the request names and waits for them to stop
// serving (up to WaitMs), so their roots are no longer held open. It
// returns how many it ended.
func (s *Shares) End(req ShareCloseReq) (int, error) {
	wait := time.Duration(req.WaitMs) * time.Millisecond
	switch {
	case req.Root != "":
		return s.hub.CloseRoot(req.Root, wait), nil
	case req.Peer != "" && req.Attachment != "":
		return s.hub.CloseAttachment(req.Peer, req.Attachment, wait), nil
	case req.Peer != "":
		return s.hub.ClosePeer(req.Peer, wait), nil
	}
	return 0, errors.New("vold shares: close needs a peer or a root")
}

// CloseRoot ends every session served from root (a replica about to be
// unmounted).
func (s *Shares) CloseRoot(root string, wait time.Duration) int {
	return s.hub.CloseRoot(root, wait)
}

// Changed tells the guests served from root that the host changed these
// root-relative paths itself.
func (s *Shares) Changed(root string, rels []string) {
	if len(rels) > 0 {
		s.hub.Changed(root, rels)
	}
}

// Status reports what is served.
func (s *Shares) Status() ShareStatus {
	s.mu.Lock()
	st := ShareStatus{Peers: len(s.grants), Listening: make([]string, 0, len(s.listeners))}
	for p := range s.listeners {
		st.Listening = append(st.Listening, p)
	}
	s.mu.Unlock()
	sort.Strings(st.Listening)
	st.Sessions = s.hub.Sessions()
	return st
}

// Close stops every listener and ends every session.
func (s *Shares) Close() {
	s.mu.Lock()
	paths := make([]string, 0, len(s.listeners))
	for p := range s.listeners {
		paths = append(paths, p)
	}
	s.grants = map[string][]ShareGrant{}
	if s.feed != nil {
		close(s.feed.done)
		s.feed = nil
	}
	s.mu.Unlock()
	for _, p := range paths {
		s.Unlisten(p)
	}
	s.hub.CloseAll(5 * time.Second)
}

// Writing reports whether a guest holds the file with this host device and
// inode open for writing (nodefs.Hub.Writing): the sequencer stream's
// producers, in host-agent, ask before they hand a version over.
func (s *Shares) Writing(dev, ino uint64) bool { return s.hub.Writing(dev, ino) }

// ShareEvent is one path a guest changed, or closed after writing, under
// Root (nodefs.Observer). Both mean the same to the one listener there is,
// the stream's producers: look at the path again.
type ShareEvent struct {
	Root string `json:"root"`
	Path string `json:"path"`
}

// shareFeedMax bounds the distinct paths a feed holds for a listener that
// is not reading. Past it a change is dropped: the producer never hears of
// it, and the replica's next commit carries it instead.
const shareFeedMax = 1 << 16

// shareFeed holds the changes not yet sent to one listener, each path once.
type shareFeed struct {
	mu      sync.Mutex
	pending map[ShareEvent]struct{}
	order   []ShareEvent
	dropped int64
	wake    chan struct{}
	done    chan struct{}
}

func (f *shareFeed) add(ev ShareEvent) {
	f.mu.Lock()
	if _, ok := f.pending[ev]; !ok {
		if len(f.order) >= shareFeedMax {
			f.dropped++
			f.mu.Unlock()
			return
		}
		f.pending[ev] = struct{}{}
		f.order = append(f.order, ev)
	}
	f.mu.Unlock()
	select {
	case f.wake <- struct{}{}:
	default:
	}
}

func (f *shareFeed) take() ([]ShareEvent, int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out, dropped := f.order, f.dropped
	f.order, f.dropped = nil, 0
	f.pending = map[ShareEvent]struct{}{}
	return out, dropped
}

// shareObserver hands the hub's observations to the feed, if one listens.
// It runs on the request that made the change, so it only notes the path.
type shareObserver struct{ s *Shares }

func (o shareObserver) note(root, p string) {
	o.s.mu.Lock()
	f := o.s.feed
	o.s.mu.Unlock()
	if f != nil {
		f.add(ShareEvent{Root: root, Path: p})
	}
}

func (o shareObserver) Changed(root, p string) { o.note(root, p) }
func (o shareObserver) Closed(root, p string)  { o.note(root, p) }

// subscribe makes a new feed the one listener; the one it replaces (an
// agent that went away) stops.
func (s *Shares) subscribe() *shareFeed {
	f := &shareFeed{pending: map[ShareEvent]struct{}{}, wake: make(chan struct{}, 1), done: make(chan struct{})}
	s.mu.Lock()
	old := s.feed
	s.feed = f
	s.mu.Unlock()
	if old != nil {
		close(old.done)
	}
	return f
}

func (s *Shares) unsubscribe(f *shareFeed) {
	s.mu.Lock()
	if s.feed == f {
		s.feed = nil
		close(f.done)
	}
	s.mu.Unlock()
}

// observe streams what guests change to w, one JSON line of events per
// batch (the first one empty: the listener is in place), until the request
// ends or a newer listener replaces this one.
func (s *Shares) observe(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, 500, rpcError{Error: "vold shares: the connection cannot stream"})
		return
	}
	f := s.subscribe()
	defer s.unsubscribe(f)
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(200)
	enc := json.NewEncoder(w)
	batch := shareEventBatch{Events: []ShareEvent{}}
	for {
		if err := enc.Encode(batch); err != nil {
			return
		}
		fl.Flush()
		select {
		case <-r.Context().Done():
			return
		case <-f.done:
			return
		case <-f.wake:
		}
		evs, dropped := f.take()
		if dropped > 0 {
			log.Printf("[vold] share observer: %d changes dropped (the listener fell behind); the next commits carry them", dropped)
		}
		batch = shareEventBatch{Events: evs, Dropped: dropped}
	}
}

type shareEventBatch struct {
	Events  []ShareEvent `json:"events"`
	Dropped int64        `json:"dropped,omitempty"`
}

type shareWritingReq struct {
	Dev uint64 `json:"dev"`
	Ino uint64 `json:"ino"`
}

type shareGrantsReq struct {
	Grants map[string][]ShareGrant `json:"grants"`
}

type shareSocketReq struct {
	Socket string `json:"socket"`
}

type shareChangedReq struct {
	Root  string   `json:"root"`
	Paths []string `json:"paths"`
}

// ServeHTTP serves the share routes (/v1/shares...) on their own, so a test
// can serve them without a daemon; the daemon's Server routes them here.
func (s *Shares) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/v1/")
	switch {
	case p == "shares" && r.Method == http.MethodGet:
		writeJSON(w, 200, s.Status())
	case p == "shares/grants" && r.Method == http.MethodPost:
		var req shareGrantsReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		if err := s.SetGrants(req.Grants); err != nil {
			writeJSON(w, 400, rpcError{Error: err.Error(), Code: "bad_request"})
			return
		}
		writeJSON(w, 200, map[string]any{})
	case p == "shares/listen" && r.Method == http.MethodPost:
		var req shareSocketReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		if err := s.Listen(req.Socket); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{})
	case p == "shares/unlisten" && r.Method == http.MethodPost:
		var req shareSocketReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		if err := validShareSocket(req.Socket); err != nil {
			writeJSON(w, 400, rpcError{Error: err.Error(), Code: "bad_request"})
			return
		}
		s.Unlisten(req.Socket)
		writeJSON(w, 200, map[string]any{})
	case p == "shares/close" && r.Method == http.MethodPost:
		var req ShareCloseReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		n, err := s.End(req)
		if err != nil {
			writeJSON(w, 400, rpcError{Error: err.Error(), Code: "bad_request"})
			return
		}
		writeJSON(w, 200, map[string]any{"closed": n})
	case p == "shares/observe" && r.Method == http.MethodGet:
		s.observe(w, r)
	case p == "shares/writing" && r.Method == http.MethodPost:
		var req shareWritingReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"writing": s.Writing(req.Dev, req.Ino)})
	case p == "shares/changed" && r.Method == http.MethodPost:
		var req shareChangedReq
		if err := decode(r, &req); err != nil {
			writeErr(w, err)
			return
		}
		s.Changed(req.Root, req.Paths)
		writeJSON(w, 200, map[string]any{})
	default:
		writeJSON(w, 404, rpcError{Error: "no such route"})
	}
}

// ShareGrants replaces every share socket's grants (Shares.SetGrants).
func (c *Client) ShareGrants(ctx context.Context, grants map[string][]ShareGrant) error {
	if grants == nil {
		grants = map[string][]ShareGrant{}
	}
	return c.do(ctx, http.MethodPost, "shares/grants", shareGrantsReq{Grants: grants}, nil)
}

// ShareListen serves a share socket (Shares.Listen).
func (c *Client) ShareListen(ctx context.Context, socket string) error {
	return c.do(ctx, http.MethodPost, "shares/listen", shareSocketReq{Socket: socket}, nil)
}

// ShareUnlisten stops serving a share socket (Shares.Unlisten).
func (c *Client) ShareUnlisten(ctx context.Context, socket string) error {
	return c.do(ctx, http.MethodPost, "shares/unlisten", shareSocketReq{Socket: socket}, nil)
}

// ShareClose ends sessions (Shares.End) and reports how many.
func (c *Client) ShareClose(ctx context.Context, req ShareCloseReq) (int, error) {
	var out struct {
		Closed int `json:"closed"`
	}
	err := c.do(ctx, http.MethodPost, "shares/close", req, &out)
	return out.Closed, err
}

// ShareChanged pushes host-side changes to the guests of root (Shares.Changed).
func (c *Client) ShareChanged(ctx context.Context, root string, paths []string) error {
	return c.do(ctx, http.MethodPost, "shares/changed", shareChangedReq{Root: root, Paths: paths}, nil)
}

// ShareWriting asks whether a guest holds the inode open for writing
// (Shares.Writing).
func (c *Client) ShareWriting(ctx context.Context, dev, ino uint64) (bool, error) {
	var out struct {
		Writing bool `json:"writing"`
	}
	err := c.do(ctx, http.MethodPost, "shares/writing", shareWritingReq{Dev: dev, Ino: ino}, &out)
	return out.Writing, err
}

// ShareObserve hands fn every path guests change through the daemon's hub
// (nodefs.Observer), from the moment ready is called (it may be nil) until
// ctx ends or the stream does: the daemon went, or another listener took
// over. It always returns an error.
func (c *Client) ShareObserve(ctx context.Context, ready func(), fn func(ShareEvent)) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://vold/v1/shares/observe", nil)
	if err != nil {
		return err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("vold shares/observe: status %d", resp.StatusCode)
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 64<<10), 64<<20)
	first := true
	for sc.Scan() {
		var b shareEventBatch
		if err := json.Unmarshal(sc.Bytes(), &b); err != nil {
			return fmt.Errorf("vold shares/observe: %w", err)
		}
		if first && ready != nil {
			ready()
		}
		first = false
		for _, ev := range b.Events {
			fn(ev)
		}
	}
	if err := sc.Err(); err != nil {
		return err
	}
	return io.ErrUnexpectedEOF
}

// ShareStatus reports what the daemon serves.
func (c *Client) ShareStatus(ctx context.Context) (ShareStatus, error) {
	var out ShareStatus
	err := c.do(ctx, http.MethodGet, "shares", nil, &out)
	return out, err
}
