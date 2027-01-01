package main

// CID 2:18061 is forwarded by CH to this VM's Unix socket, independently of
// volume helpers. This is disposable host-local identity, not CP authority.
import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	kortixRelayPort    = 18061
	kortixRelayMaxBody = int64(1 << 30)
	kortixRelayIdle    = 600 * time.Second
)

type kortixRelayWire struct {
	V               int    `json:"v"`
	SandboxID       string `json:"sandbox_id"`
	AgentInstanceID string `json:"agent_instance_id"`
	Generation      uint64 `json:"generation,string"`
}

type kortixRelayState struct {
	generation        uint64
	owner             uint64
	vm                *vmEntry
	epoch             uint64
	blocked, recovery bool
	pending           chan struct{}
	listener          *kortixRelayListener
}

// Lock order: vmsMu -> kortixRelaysMu. Revocation never acquires vmsMu:
// untrackVM already holds it. Listener setup runs outside these locks; revocation
// closes sockets synchronously before returning to lifecycle work.
var (
	kortixRelaysMu    sync.Mutex
	kortixRelays      = map[string]*kortixRelayState{}
	kortixRelaySeq    uint64
	kortixRelayListen = net.Listen
)

func kortixRelaySocket(id string) string {
	return filepath.Join(jailDirFor(id), "vsock.sock_"+strconv.Itoa(kortixRelayPort))
}

func kortixRelayID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// Teardown, untrack and CH death retire this authorization generation, not
// the latest start command: restoreVM tears down its old VM before replacing it.
func kortixRelayRevoke(id string) uint64 {
	return kortixRelayInvalidate(id, false)
}

// A new command or an autonomous pause supersedes any pending start completion.
func kortixRelaySupersede(id string) uint64 {
	return kortixRelayInvalidate(id, true)
}

func kortixRelayInvalidate(id string, supersede bool) uint64 {
	if id == "" {
		return 0
	}
	kortixRelaysMu.Lock()
	defer kortixRelaysMu.Unlock()
	s := kortixRelays[id]
	if s == nil {
		if os.Getenv("PT_KORTIX_RELAY") != "1" {
			return 0
		}
		s = &kortixRelayState{}
		kortixRelays[id] = s
	}
	kortixRelaySeq++
	s.generation = kortixRelaySeq
	s.blocked = true
	if supersede {
		s.owner = s.generation
	}
	if s.listener != nil {
		s.listener.close()
		s.listener = nil
	}
	if supersede {
		return s.owner
	}
	return s.generation
}

// Only the lifecycle which dispatched this fence can restore eligibility, and
// only for the exact VM it observed running at completion. A later stop wins.
func kortixRelayRunning(id string, owner uint64, vm *vmEntry) {
	if owner == 0 || vm == nil || os.Getenv("PT_KORTIX_RELAY") != "1" {
		return
	}
	// Synchronous: the command may report the guest running only after listener
	// setup has finished. Relay failure is not guest failure; binding reads fail.
	if _, err := kortixRelayActivate(id, owner, vm); err != nil {
		log.Printf("[host-agent] %s: kortix relay unavailable: %v", id, err)
	}
}

// Recovery is provider-owned too. Only trackVM's adopted entries qualify, and
// an existing revocation is never cleared by this periodic reconcile.
func kortixRelayReconcile() {
	if os.Getenv("PT_KORTIX_RELAY") != "1" {
		return
	}
	vmsMu.Lock()
	adopted := map[string]*vmEntry{}
	for id, vm := range vms {
		if vm != nil && vm.kortixRelayAdopted {
			adopted[id] = vm
		}
	}
	vmsMu.Unlock()
	for id, vm := range adopted {
		_, _ = kortixRelayActivate(id, 0, vm)
	}
}

// Called before hotBeforeCommand and before any lifecycle work. Payload identity
// is also revoked if a malformed command disagrees with its sandbox envelope.
func kortixRelayDispatch(op, id string, payload json.RawMessage) (string, uint64) {
	if !vmLifecycleOps[op] && !vmTeardownOps[op] {
		return "", 0
	}
	var p struct {
		SandboxID string `json:"sandboxId"`
	}
	_ = json.Unmarshal(payload, &p)
	if p.SandboxID != "" && p.SandboxID != id {
		kortixRelaySupersede(id)
		return p.SandboxID, kortixRelaySupersede(p.SandboxID)
	}
	return id, kortixRelaySupersede(id)
}

func kortixRelayBindingCommand(c hostCommand) (any, string) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		Activate  bool   `json:"activate"`
	}
	if json.Unmarshal(c.Payload, &p) != nil || !kortixRelayID(p.SandboxID) || (c.SandboxID != nil && *c.SandboxID != p.SandboxID) {
		return nil, "kortix relay: sandbox identity mismatch"
	}
	if p.Activate {
		return nil, "kortix relay: binding command is read-only"
	}
	b, err := kortixRelayBinding(p.SandboxID)
	if err != nil {
		return nil, err.Error()
	}
	return b, ""
}

// A binding read never creates state, listeners or eligibility.
func kortixRelayBinding(id string) (*kortixRelayWire, error) {
	if os.Getenv("PT_KORTIX_RELAY") != "1" || !kortixRelayID(id) {
		return nil, errors.New("kortix relay unavailable")
	}
	vmsMu.Lock()
	defer vmsMu.Unlock()
	kortixRelaysMu.Lock()
	defer kortixRelaysMu.Unlock()
	s := kortixRelays[id]
	vm := vms[id]
	if s == nil || s.blocked || vm == nil || s.vm != vm || s.epoch != vm.epoch || isHotPaused(id) || s.listener == nil {
		return nil, errors.New("kortix relay: no active listener")
	}
	s.listener.mu.Lock()
	closed := s.listener.closed
	s.listener.mu.Unlock()
	if _, err := os.Stat(kortixRelaySocket(id)); err != nil || closed {
		return nil, errors.New("kortix relay: listener unavailable")
	}
	return &s.listener.binding, nil
}

// owner != 0 is the latest successful lifecycle command, allowed its own busy
// hold. owner == 0 is recovery and must be an adopted, idle, running VM.
func kortixRelayActivate(id string, owner uint64, vm *vmEntry) (*kortixRelayWire, error) {
	if os.Getenv("PT_KORTIX_RELAY") != "1" || !kortixRelayID(id) {
		return nil, errors.New("kortix relay unavailable")
	}
	vmsMu.Lock()
	kortixRelaysMu.Lock()
	s := kortixRelays[id]
	eligible := vm != nil && vms[id] == vm && vm.jailDir == jailDirFor(id) && !isHotPaused(id)
	busy := sandboxBusy(id)
	if owner != 0 {
		busy = sandboxBusyElsewhere(id)
	}
	if !eligible || busy || (owner == 0 && (!vm.kortixRelayAdopted || !strings.EqualFold(vm.chState, "Running"))) || (owner != 0 && (s == nil || s.owner != owner)) {
		kortixRelaysMu.Unlock()
		vmsMu.Unlock()
		return nil, errors.New("kortix relay: no eligible live VM")
	}
	if s == nil {
		kortixRelaySeq++
		s = &kortixRelayState{generation: kortixRelaySeq, vm: vm, epoch: vm.epoch, recovery: true}
		kortixRelays[id] = s
	}
	if s.pending != nil && owner != 0 {
		done := s.pending
		kortixRelaysMu.Unlock()
		vmsMu.Unlock()
		<-done
		return kortixRelayActivate(id, owner, vm)
	}
	if s.pending != nil || (owner == 0 && (!s.recovery || s.blocked || s.vm != vm || s.epoch != vm.epoch)) {
		kortixRelaysMu.Unlock()
		vmsMu.Unlock()
		return nil, errors.New("kortix relay: activation unavailable")
	}
	if owner != 0 {
		s.vm, s.epoch, s.blocked, s.recovery = vm, vm.epoch, false, false
	}
	if s.listener != nil {
		b := s.listener.binding
		kortixRelaysMu.Unlock()
		vmsMu.Unlock()
		return &b, nil
	}
	b := kortixRelayWire{1, id, agentInstanceID, s.generation}
	s.pending = make(chan struct{})
	kortixRelaysMu.Unlock()
	vmsMu.Unlock()
	h, err := newKortixRelayListener(id, b)
	vmsMu.Lock()
	kortixRelaysMu.Lock()
	defer vmsMu.Unlock()
	defer kortixRelaysMu.Unlock()
	close(s.pending)
	s.pending = nil
	currentOwner := s.owner == owner
	if owner != 0 && currentOwner {
		s.owner = 0
	} // consume authority even on setup failure
	busy = sandboxBusy(id)
	if owner != 0 {
		busy = sandboxBusyElsewhere(id)
	}
	valid := s.generation == b.Generation && !s.blocked && vms[id] == vm && vm.epoch == s.epoch && !isHotPaused(id) && !busy && (owner == 0 || currentOwner)
	if err != nil {
		return nil, fmt.Errorf("kortix relay: listen: %w", err)
	}
	if !valid {
		h.close()
		return nil, errors.New("kortix relay: activation revoked")
	}
	s.listener = h
	go func() { _ = h.server.Serve(h); h.close() }()
	return &b, nil
}

type kortixRelayListener struct {
	net.Listener
	server    *http.Server
	transport *http.Transport
	ctx       context.Context
	cancel    context.CancelFunc
	binding   kortixRelayWire
	mu        sync.Mutex
	closed    bool
	conns     map[*kortixRelayConn]bool
}

type kortixRelayConn struct {
	net.Conn
	owner *kortixRelayListener
	body  atomic.Bool
}

func (c *kortixRelayConn) Read(p []byte) (int, error) {
	// Server owns the 5 s header deadline; only body reads get the idle window.
	if c.body.Load() {
		_ = c.Conn.SetReadDeadline(time.Now().Add(kortixRelayIdle))
	}
	return c.Conn.Read(p)
}
func (c *kortixRelayConn) Write(p []byte) (int, error) {
	_ = c.Conn.SetWriteDeadline(time.Now().Add(kortixRelayIdle))
	return c.Conn.Write(p)
}
func (c *kortixRelayConn) Close() error {
	err := c.Conn.Close()
	c.owner.mu.Lock()
	delete(c.owner.conns, c)
	c.owner.mu.Unlock()
	return err
}

func newKortixRelayListener(id string, b kortixRelayWire) (*kortixRelayListener, error) {
	path := kortixRelaySocket(id)
	// The jail must already belong to a tracked VM. Never create/adopt a VM here.
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	ln, err := kortixRelayListen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		ln.Close()
		return nil, err
	}
	chownForRunningCH(jailAPISock(id), path)
	ctx, cancel := context.WithCancel(context.Background())
	t := cpTransport.Clone()
	t.ResponseHeaderTimeout = 30 * time.Second
	t.MaxResponseHeaderBytes = 128 << 10
	// A dedicated HTTP/1 connection per opaque POST prevents transport replay
	// (including HTTP/2 REFUSED_STREAM retry), while inheriting CP's dial/TLS route.
	t.DisableKeepAlives = true
	t.DisableCompression = true
	t.ForceAttemptHTTP2 = false
	t.Protocols = new(http.Protocols)
	t.Protocols.SetHTTP1(true)
	t.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
	if t.TLSClientConfig != nil {
		t.TLSClientConfig.NextProtos = []string{"http/1.1"}
	}
	h := &kortixRelayListener{Listener: ln, transport: t, ctx: ctx, cancel: cancel, binding: b, conns: map[*kortixRelayConn]bool{}}
	h.server = &http.Server{
		// net/http adds 4096 bytes of read-buffer slack to MaxHeaderBytes.
		Handler: http.HandlerFunc(h.handle), MaxHeaderBytes: (128 << 10) - 4096, ReadHeaderTimeout: 5 * time.Second,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return context.WithValue(ctx, kortixRelayConnKey{}, c)
		},
	}
	h.server.SetKeepAlivesEnabled(false)
	return h, nil
}

type kortixRelayConnKey struct{}

// Bound accepted sockets, not merely handlers: slow headers consume one of eight.
func (h *kortixRelayListener) Accept() (net.Conn, error) {
	for {
		c, err := h.Listener.Accept()
		if err != nil {
			return nil, err
		}
		h.mu.Lock()
		if h.closed {
			h.mu.Unlock()
			c.Close()
			return nil, net.ErrClosed
		}
		if len(h.conns) >= 8 {
			h.mu.Unlock()
			c.Close()
			continue
		}
		rc := &kortixRelayConn{Conn: c, owner: h}
		h.conns[rc] = true
		h.mu.Unlock()
		return rc, nil
	}
}
func (h *kortixRelayListener) close() {
	h.cancel()
	h.mu.Lock()
	h.closed = true
	// Close underlying connections directly: wrapper.Close takes this same lock.
	for c := range h.conns {
		_ = c.Conn.Close()
	}
	h.mu.Unlock()
	h.Listener.Close()
	h.server.Close()
	h.transport.CloseIdleConnections()
}

var kortixRelayRequestHeaders = map[string]bool{
	"Content-Type": true, "X-Kortix-Relay": true, "X-Kortix-Relay-Meta": true,
	"X-Kortix-Relay-Probe": true, "X-Kortix-Session-Token": true,
	"X-Kortix-Workspace-Id": true, "X-Kortix-Secret-Identifier": true,
}
var kortixRelayResponseHeaders = map[string]bool{
	"Content-Type": true, "Retry-After": true, "X-Kortix-Relay-Status": true, "X-Kortix-Relay-Error": true, "X-Kortix-Relay": true,
}

func (h *kortixRelayListener) handle(w http.ResponseWriter, r *http.Request) {
	// Date is not relay metadata; suppress net/http's automatic header.
	w.Header()["Date"] = nil
	conn := r.Context().Value(kortixRelayConnKey{}).(*kortixRelayConn)
	conn.body.Store(true)
	vmsMu.Lock()
	kortixRelaysMu.Lock()
	s := kortixRelays[h.binding.SandboxID]
	vm := vms[h.binding.SandboxID]
	live := s != nil && !s.blocked && s.listener == h && s.generation == h.binding.Generation && vm != nil && s.vm == vm && s.epoch == vm.epoch && !isHotPaused(h.binding.SandboxID)
	kortixRelaysMu.Unlock()
	vmsMu.Unlock()
	if !live {
		http.Error(w, "relay binding revoked", http.StatusServiceUnavailable)
		return
	}
	if r.Method != "POST" || (r.RequestURI != "/broker" && r.RequestURI != "/relay" && r.RequestURI != "/probe") || len(r.Trailer) > 0 {
		http.Error(w, "invalid relay request", http.StatusBadRequest)
		return
	}
	for k, vs := range r.Header {
		if kortixRelayRequestHeaders[k] || k == "Content-Length" {
			continue
		}
		if k == "Connection" && len(vs) == 1 && strings.EqualFold(vs[0], "close") {
			continue
		}
		http.Error(w, "invalid relay header", http.StatusBadRequest)
		return
	}
	if r.ContentLength > kortixRelayMaxBody {
		http.Error(w, "relay body too large", http.StatusRequestEntityTooLarge)
		return
	}
	if os.Getenv("PT_KORTIX_RELAY") != "1" {
		http.Error(w, "relay unavailable", http.StatusServiceUnavailable)
		return
	}
	_ = http.NewResponseController(w).EnableFullDuplex()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(h.ctx, cancel)
	defer stop()
	timer := time.AfterFunc(kortixRelayIdle, func() { cancel(); conn.Conn.Close() })
	defer timer.Stop()
	touch := func() { timer.Reset(kortixRelayIdle) }
	body := http.MaxBytesReader(w, r.Body, kortixRelayMaxBody)
	defer body.Close()
	upstream, err := http.NewRequestWithContext(ctx, "POST", cpURL+"/internal/hosts/"+hostID+"/kortix-relay/"+h.binding.SandboxID+r.RequestURI, &kortixRelayReader{r: body, touch: touch})
	if err != nil {
		http.Error(w, "relay unavailable", http.StatusBadGateway)
		return
	}
	upstream.ContentLength = r.ContentLength
	upstream.Close = true
	for k, vs := range r.Header {
		if kortixRelayRequestHeaders[k] {
			upstream.Header[k] = append([]string(nil), vs...)
		}
	}
	upstream.Header.Set("Authorization", "Bearer "+bearerToken())
	upstream.Header.Set("X-PT-Relay-Agent", h.binding.AgentInstanceID)
	upstream.Header.Set("X-PT-Relay-Generation", strconv.FormatUint(h.binding.Generation, 10))
	// RoundTrip never follows redirects. No GetBody, idempotency key or retries.
	resp, err := h.transport.RoundTrip(upstream)
	if err != nil {
		http.Error(w, "relay upstream unavailable", http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	if resp.ContentLength > kortixRelayMaxBody {
		http.Error(w, "relay response too large", http.StatusBadGateway)
		return
	}
	for k, vs := range resp.Header {
		if kortixRelayResponseHeaders[k] {
			w.Header()[k] = append([]string(nil), vs...)
		}
	}
	// Do not synthesize Content-Type by inspecting opaque payload bytes.
	if _, ok := w.Header()["Content-Type"]; !ok {
		w.Header()["Content-Type"] = nil
	}
	w.WriteHeader(resp.StatusCode)
	if err := http.NewResponseController(w).Flush(); err != nil {
		return
	}
	limited := &kortixRelayBoundedReader{r: &kortixRelayReader{r: resp.Body, touch: touch}, left: kortixRelayMaxBody}
	if _, err := io.Copy(&kortixRelayWriter{w: w, touch: touch}, limited); err != nil {
		panic(http.ErrAbortHandler)
	}
}

type kortixRelayReader struct {
	r     io.Reader
	touch func()
}

func (r *kortixRelayReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if n > 0 {
		r.touch()
	}
	return n, err
}

type kortixRelayWriter struct {
	w     http.ResponseWriter
	touch func()
}

func (w *kortixRelayWriter) Write(p []byte) (int, error) {
	n, err := w.w.Write(p)
	if n > 0 {
		w.touch()
	}
	if err == nil {
		err = http.NewResponseController(w.w).Flush()
	}
	return n, err
}

type kortixRelayBoundedReader struct {
	r    io.Reader
	left int64
}

func (r *kortixRelayBoundedReader) Read(p []byte) (int, error) {
	if r.left == 0 {
		var one [1]byte
		n, err := r.r.Read(one[:])
		if n > 0 {
			return 0, errors.New("relay response too large")
		}
		return 0, err
	}
	if int64(len(p)) > r.left {
		p = p[:r.left]
	}
	n, err := r.r.Read(p)
	r.left -= int64(n)
	return n, err
}
