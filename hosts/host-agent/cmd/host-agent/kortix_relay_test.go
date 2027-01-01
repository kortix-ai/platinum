package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// Real HTTP at both boundaries, carried over Unix sockets. No hypervisor or CP.
func relayFixture(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	t.Setenv("PT_KORTIX_RELAY", "1")
	root, err := os.MkdirTemp("", "kr-")
	if err != nil {
		t.Fatal(err)
	}
	oldRoot, oldCP, oldHost, oldKey := dataRoot, cpURL, hostID, hostKey
	dataRoot, cpURL, hostID, hostKey = root, "http://relay-fixture", "host_fixture", "synthetic-host-key"
	upstream, err := net.Listen("unix", filepath.Join(root, "cp.sock"))
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler}
	go server.Serve(upstream)
	oldTransport := cpTransport
	cpTransport = oldTransport.Clone()
	cpTransport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", upstream.Addr().String())
	}
	for _, id := range []string{"sbx_A", "sbx_B"} {
		dir := jailDirFor(id)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		vmsMu.Lock()
		vms[id] = &vmEntry{jailDir: dir, epoch: bootEpochCounter.Add(1), chState: "Running", kortixRelayAdopted: true}
		vmsMu.Unlock()
	}
	t.Cleanup(func() {
		for _, id := range []string{"sbx_A", "sbx_B"} {
			kortixRelayRevoke(id)
			kortixRelaysMu.Lock()
			delete(kortixRelays, id)
			kortixRelaysMu.Unlock()
			vmsMu.Lock()
			delete(vms, id)
			vmsMu.Unlock()
		}
		server.Close()
		cpTransport.CloseIdleConnections()
		dataRoot, cpURL, hostID, hostKey, cpTransport = oldRoot, oldCP, oldHost, oldKey, oldTransport
		os.RemoveAll(root)
	})
	return "sbx_A"
}

func relayConn(t *testing.T, id string) net.Conn {
	t.Helper()
	c, err := net.Dial("unix", kortixRelaySocket(id))
	if err != nil {
		t.Fatal(err)
	}
	c.SetDeadline(time.Now().Add(5 * time.Second))
	t.Cleanup(func() { c.Close() })
	return c
}
func relayPost(t *testing.T, id, path, headers, body string) (*http.Response, net.Conn) {
	t.Helper()
	c := relayConn(t, id)
	fmt.Fprintf(c, "POST %s HTTP/1.1\r\nHost: guest\r\nContent-Length: %d\r\n%s\r\n%s", path, len(body), headers, body)
	r, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Body.Close() })
	return r, c
}

func TestKortixRelayBindingAndGeneration(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) })
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("verify created listener")
	}
	b, err := relayActivateRecovered(id)
	if err != nil {
		t.Fatal(err)
	}
	if b.V != 1 || b.SandboxID != id || b.AgentInstanceID != agentInstanceID || b.Generation == 0 {
		t.Fatalf("binding: %+v", b)
	}
	b2, err := kortixRelayBinding(id)
	if err != nil || *b2 != *b {
		t.Fatalf("verify: %+v %v", b2, err)
	}
	payload, _ := json.Marshal(map[string]any{"sandboxId": "sbx_B", "activate": true})
	_, msg := kortixRelayBindingCommand(hostCommand{SandboxID: &id, Payload: payload})
	if msg == "" {
		t.Fatal("same-host sandbox B accepted under A command")
	}
	if _, err := kortixRelayBinding("sbx_B"); err == nil {
		t.Fatal("mismatch activated B")
	}
	_, fence := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("revoked VM reactivated")
	}
	vmsMu.Lock()
	v := vms[id]
	vmsMu.Unlock()
	kortixRelayRunning(id, fence, v)
	b2, err = kortixRelayBinding(id)
	if err != nil || b2.Generation <= b.Generation {
		t.Fatalf("new binding: %+v %v", b2, err)
	}
	kortixRelayRevoke(id)
	kortixRelayRunning(id, fence, v)
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("late lifecycle completion cleared newer revoke")
	}
}

func TestKortixRelayOpaqueStreamingAndAllowlist(t *testing.T) {
	sentinel := "\x00opaque\xff\n{not-json}\r\n"
	seen := make(chan string, 1)
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/hosts/host_fixture/kortix-relay/sbx_A/relay" || r.Header.Get("Authorization") != "Bearer synthetic-host-key" || r.Header.Get("X-PT-Relay-Agent") != agentInstanceID || r.Header.Get("X-PT-Relay-Generation") == "" {
			t.Error("wrong host binding or auth")
		}
		body, _ := io.ReadAll(r.Body)
		seen <- string(body)
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Kortix-Relay", "1")
		w.Header().Set("X-Not-Allowed", "secret")
		w.Write([]byte(sentinel))
		w.(http.Flusher).Flush()
	})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	r, c := relayPost(t, id, "/relay", "Content-Type: application/octet-stream\r\nX-Kortix-Relay: 1\r\n", sentinel)
	body, err := io.ReadAll(r.Body)
	if err != nil || string(body) != sentinel || <-seen != sentinel {
		t.Fatalf("opaque stream changed: %q %v", body, err)
	}
	if r.Header.Get("X-Not-Allowed") != "" {
		t.Fatal("response header escaped allowlist")
	}
	if _, err = c.Read(make([]byte, 1)); err == nil {
		t.Fatal("keepalive enabled")
	}
	for _, path := range []string{"/unknown", "/relay/sbx_B", "/relay?target=sbx_B", "http://attacker/relay"} {
		r, _ := relayPost(t, id, path, "", "")
		if r.StatusCode < 400 {
			t.Fatalf("path %s accepted", path)
		}
	}
	for _, h := range []string{"Authorization: injected", "X-PT-Relay-Agent: injected", "X-PT-Relay-Generation: 9", "X-Sandbox-Id: sbx_B"} {
		r, _ := relayPost(t, id, "/relay", h+"\r\n", "")
		if r.StatusCode < 400 {
			t.Fatalf("header %s accepted", h)
		}
	}
}

func TestKortixRelayRateLimitResponseHeaders(t *testing.T) {
	for _, op := range []string{"broker", "relay"} {
		for _, retryAfter := range []string{"7", "Wed, 21 Oct 2037 07:28:00 GMT"} {
			t.Run(op+"/"+retryAfter, func(t *testing.T) {
				sentinel := "\x00rate-limited\xff\n"
				id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
					if r.URL.Path != "/internal/hosts/host_fixture/kortix-relay/sbx_A/"+op {
						t.Error("wrong fixed operation")
					}
					io.Copy(io.Discard, r.Body)
					w.Header().Set("Retry-After", retryAfter)
					w.Header().Set("Content-Type", "application/octet-stream")
					w.Header().Set("X-Kortix-Relay-Error", "rate_limited")
					w.Header().Set("Set-Cookie", "never=forward")
					w.Header().Set("Authorization", "never-forward")
					w.Header().Set("X-Not-Allowed", "drop")
					w.WriteHeader(http.StatusTooManyRequests)
					io.WriteString(w, sentinel[:1])
					w.(http.Flusher).Flush()
					io.WriteString(w, sentinel[1:])
				})
				if _, err := relayActivateRecovered(id); err != nil {
					t.Fatal(err)
				}
				response, _ := relayPost(t, id, "/"+op, "", "request")
				if response.StatusCode != http.StatusTooManyRequests || response.Header.Get("Retry-After") != retryAfter {
					t.Fatalf("rate limit response: status=%d retry-after=%q", response.StatusCode, response.Header.Get("Retry-After"))
				}
				if response.Header.Get("Content-Type") != "application/octet-stream" || response.Header.Get("X-Kortix-Relay-Error") != "rate_limited" {
					t.Fatal("existing response metadata changed")
				}
				for _, key := range []string{"Set-Cookie", "Authorization", "X-Not-Allowed"} {
					if response.Header.Get(key) != "" {
						t.Fatalf("unrelated response header forwarded: %s", key)
					}
				}
				body, err := io.ReadAll(response.Body)
				if err != nil || string(body) != sentinel {
					t.Fatalf("rate limit body changed: %q %v", body, err)
				}
			})
		}
	}
}

func TestKortixRelayRevokeClosesStreamAndCancelsCP(t *testing.T) {
	cancelled := make(chan struct{})
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Write([]byte("sentinel"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	r, _ := relayPost(t, id, "/relay", "", "")
	first := make([]byte, len("sentinel"))
	if _, err := io.ReadFull(r.Body, first); err != nil {
		t.Fatal(err)
	}
	kortixRelayRevoke(id)
	if _, err := r.Body.Read(make([]byte, 1)); err == nil {
		t.Fatal("stream survived revoke")
	}
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream not cancelled")
	}
	if _, err := net.Dial("unix", kortixRelaySocket(id)); err == nil {
		t.Fatal("listener survived revoke")
	}
}

func TestKortixRelayDelayedActivationCannotClearRevoke(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	oldListen := kortixRelayListen
	entered, release := make(chan struct{}), make(chan struct{})
	kortixRelayListen = func(network, path string) (net.Listener, error) {
		close(entered)
		<-release
		return net.Listen(network, path)
	}
	defer func() { kortixRelayListen = oldListen }()
	done := make(chan error, 1)
	go func() { _, err := relayActivateRecovered(id); done <- err }()
	<-entered
	kortixRelayRevoke(id)
	close(release)
	if err := <-done; err == nil {
		t.Fatal("late listen cleared revoke")
	}
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("late listener survived")
	}
}

func TestKortixRelayOffAndHeaderCap(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("oversized request forwarded") })
	t.Setenv("PT_KORTIX_RELAY", "0")
	kortixRelayReconcile()
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("disabled reconcile created binding")
	}
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("default-off bypass")
	}
	t.Setenv("PT_KORTIX_RELAY", "1")
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	r, _ := relayPost(t, id, "/relay", "X-Kortix-Relay-Meta: "+strings.Repeat("a", 140<<10)+"\r\n", "")
	if r.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Fatalf("header cap: %d", r.StatusCode)
	}
}

func TestKortixRelayGuestDisconnectCancelsCP(t *testing.T) {
	cancelled := make(chan struct{})
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.Write([]byte("sentinel"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	resp, c := relayPost(t, id, "/probe", "", "")
	if _, err := io.ReadFull(resp.Body, make([]byte, len("sentinel"))); err != nil {
		t.Fatal(err)
	}
	c.Close()
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("guest disconnect did not cancel upstream")
	}
}

func TestKortixRelayNoRedirectOrRetry(t *testing.T) {
	var calls atomic.Int32
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Location", "http://must-not-follow.invalid/")
		w.WriteHeader(http.StatusTemporaryRedirect)
		w.Write([]byte("redirect-sentinel"))
	})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	resp, _ := relayPost(t, id, "/broker", "", "")
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 307 || string(b) != "redirect-sentinel" || calls.Load() != 1 || resp.Header.Get("Location") != "" {
		t.Fatalf("redirect/replay: %d %q calls=%d", resp.StatusCode, b, calls.Load())
	}
}

func TestKortixRelayEightAcceptedConnections(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	kortixRelaysMu.Lock()
	h := kortixRelays[id].listener
	kortixRelaysMu.Unlock()
	for i := 1; i <= 8; i++ {
		c := relayConn(t, id)
		fmt.Fprint(c, "POST /relay HTTP/1.1\r\n") // deliberately incomplete headers
		deadline := time.Now().Add(time.Second)
		for {
			h.mu.Lock()
			n := len(h.conns)
			h.mu.Unlock()
			if n == i {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("accepted %d, wanted %d", n, i)
			}
			time.Sleep(time.Millisecond)
		}
	}
	c := relayConn(t, id)
	fmt.Fprint(c, "POST /relay HTTP/1.1\r\n")
	if _, err := c.Read(make([]byte, 1)); err == nil {
		t.Fatal("ninth accepted socket was not closed")
	}
}

func TestKortixRelayBodyBounds(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) { t.Error("oversized declared body reached CP") })
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	c := relayConn(t, id)
	fmt.Fprintf(c, "POST /relay HTTP/1.1\r\nHost: guest\r\nContent-Length: %d\r\n\r\n", kortixRelayMaxBody+1)
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 413 {
		t.Fatalf("oversized request: %d", resp.StatusCode)
	}
	// Same bounded-reader implementation as a 1 GiB response, with a tiny limit.
	r := &kortixRelayBoundedReader{r: strings.NewReader("123456"), left: 5}
	b, err := io.ReadAll(r)
	if err == nil || string(b) != "12345" {
		t.Fatalf("response limit leaked bytes: %q %v", b, err)
	}
	r = &kortixRelayBoundedReader{r: strings.NewReader("12345"), left: 5}
	b, err = io.ReadAll(r)
	if err != nil || string(b) != "12345" {
		t.Fatalf("exact response limit: %q %v", b, err)
	}
}

func TestKortixRelayCurrentVMPointerAndBusyRecovery(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	markSandboxBusy(id)
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("busy recovered VM activated")
	}
	clearSandboxBusy(id)
	_, err := relayActivateRecovered(id)
	if err != nil {
		t.Fatal(err)
	}
	_, owner := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	vmsMu.Lock()
	old := vms[id]
	replacement := *old
	vms[id] = &replacement
	vmsMu.Unlock()
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("new VM with reused epoch inherited binding")
	}
	kortixRelayRunning(id, owner, old)
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("late completion adopted replacement pointer")
	}
}

func TestKortixRelayTransportDoesNotReplayFailedPOST(t *testing.T) {
	var calls atomic.Int32
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		io.Copy(io.Discard, r.Body)
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		c.Close()
	})
	if _, err := relayActivateRecovered(id); err != nil {
		t.Fatal(err)
	}
	resp, _ := relayPost(t, id, "/relay", "", "opaque-request")
	io.Copy(io.Discard, resp.Body)
	if resp.StatusCode != 502 || calls.Load() != 1 {
		t.Fatalf("failed POST replayed: status=%d calls=%d", resp.StatusCode, calls.Load())
	}
	kortixRelaysMu.Lock()
	h := kortixRelays[id].listener
	kortixRelaysMu.Unlock()
	if h.transport.ResponseHeaderTimeout != 30*time.Second || h.transport.Protocols.HTTP2() || !h.transport.DisableCompression || !h.transport.DisableKeepAlives || h.server.ReadHeaderTimeout != 5*time.Second {
		t.Fatal("transport limits differ from protocol")
	}
}

func TestKortixRelayLifecycleDispatchFence(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	b, err := relayActivateRecovered(id)
	if err != nil {
		t.Fatal(err)
	}
	target, fence := kortixRelayDispatch("sandbox.stop", id, []byte(`{"sandboxId":"sbx_A"}`))
	if target != id || fence <= b.Generation {
		t.Fatal("stop dispatch missed revocation")
	}
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	_, startFence := kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	// An independent stop while start was in flight must win over its late success.
	kortixRelayDispatch("sandbox.stop", id, []byte(`{"sandboxId":"sbx_A"}`))
	kortixRelayRunning(id, startFence, vm)
	if _, err := relayActivateRecovered(id); err == nil {
		t.Fatal("lifecycle success cleared later death fence")
	}
	_, startFence = kortixRelayDispatch("sandbox.start", id, []byte(`{"sandboxId":"sbx_A"}`))
	kortixRelayRunning(id, startFence, vm)
	if _, err := kortixRelayBinding(id); err != nil {
		t.Fatal(err)
	}
}

func TestKortixRelayBindingGenerationIsDecimalString(t *testing.T) {
	id := relayFixture(t, func(w http.ResponseWriter, r *http.Request) {})
	if _, err := kortixRelayBinding(id); err == nil {
		t.Fatal("unknown binding verified")
	}
	kortixRelaysMu.Lock()
	_, exists := kortixRelays[id]
	kortixRelaysMu.Unlock()
	if exists {
		t.Fatal("read-only verification created relay state")
	}
	b, err := relayActivateRecovered(id)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Generation string `json:"generation"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatalf("generation is not a JSON string: %s (%v)", raw, err)
	}
	if wire.Generation == "" {
		t.Fatal("empty generation")
	}
}

// Internal provider recovery entry point, never the CP binding command.
func relayActivateRecovered(id string) (*kortixRelayWire, error) {
	vmsMu.Lock()
	vm := vms[id]
	vmsMu.Unlock()
	return kortixRelayActivate(id, 0, vm)
}
