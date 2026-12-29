package main

// HTTPS-over-vsock-rpc proxy. Lets a remote control plane forward framed-JSON
// RPCs into a sandbox's AF_VSOCK socket — the CP can live on its own box,
// the unix socket only makes sense on the host where Cloud Hypervisor runs.
//
// Exposes three paths under :18048, each fronted by:
//   nft IP-allowlist → TLS server cert → optional mTLS → ADMIN_TOKEN bearer
//
//   POST /v1/vsock-rpc/<sbx>           single request, single framed reply
//                                       (ping / exec / stat / list / mkdir / delete / write_file)
//                                       streamed to the guest without ReadAll
//   POST /v1/vsock-rpc-stream/<sbx>    single request, streamed bytes back
//                                       (read_file: ack frame + raw bytes + EOF)
//   GET  /v1/vsock-rpc-pty/<sbx>       Upgrade: aec-pty → bidi PTY pipe, ?rows=&cols= is its size
//
// The function lives in its own file so main.go doesn't have to host ~400
// lines of HTTP routing + auth + hijack logic.

import (
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// execVsockDeadline backstops the framed-JSON RPC connection (exec and friends).
// It MUST stay >= the largest timeout_ms the control plane will admit — that cap
// is 300000 in apps/api/src/api/sandboxes.ts (ExecBody) and is what the OpenAPI
// schema and docs/exec.md advertise. If this drops below that, execs in the gap
// are accepted by the API and then killed here mid-flight.
const execVsockDeadline = 305 * time.Second

// ptyRequest is the message that starts a terminal in the guest, in the size
// that was asked for. A side that was not, or that no window has, is left out,
// and the guest takes its own: 24 rows, 80 columns. So does a guest whose
// agent does not read them.
func ptyRequest(asked url.Values) []byte {
	msg := struct {
		Op   string `json:"op"`
		Rows int    `json:"rows,omitempty"`
		Cols int    `json:"cols,omitempty"`
	}{Op: "pty"}
	for side, n := range map[string]*int{"rows": &msg.Rows, "cols": &msg.Cols} {
		if v, err := strconv.Atoi(asked.Get(side)); err == nil && v > 0 && v <= 1000 {
			*n = v
		}
	}
	b, _ := json.Marshal(msg)
	return b
}

const maxWriteFileBytes = 128 * 1024 * 1024
const maxWriteFileHeaderBytes = 64 * 1024

// vsockRPCMaxRequestBytes bounds a single-reply request body. It was a bare
// io.LimitReader(r.Body, 16 MiB), which does not refuse a larger body — it
// TRUNCATES it. A write_file whose JSON header declares 24 MiB then reaches the
// guest with 16 MiB of payload; the guest keeps reading for bytes that never
// come, the CP aborts at its 120 s deadline (Caddy had already answered 504 at
// 60 s), and the guest is left holding a truncated file. Prod 2026-09-16
// 17:27Z, measured with a 24 MiB PUT: 97 s, HTTP 500, 16,777,141 bytes on disk.
// The CP's MAX_REQUEST_BODY_BYTES is 128 MiB; this is that plus header room,
// and a body over it is refused whole with 413 — never cut.
const vsockRPCMaxRequestBytes = 128*1024*1024 + 64*1024

// startVsockRPCProxy serves a tiny HTTPS endpoint that lets a remote control
// plane forward framed-JSON RPCs to a sandbox's vsock socket. It exists so
// the CP can live on a separate machine — the unix socket only makes sense
// on the host where CH runs.
//
// Two paths:
//
//	POST /v1/vsock-rpc/<sandbox-id>          — single request, single reply
//	  For ops whose reply is one framed-JSON frame: ping/exec/stat/list/
//	  mkdir/delete/write_file.
//
//	POST /v1/vsock-rpc-stream/<sandbox-id>   — single request, streamed reply
//	  For ops whose reply is "ack frame + raw bytes until EOF": read_file.
//	  The handler pipes everything from the vsock conn to the response body
//	  and flushes — the client reads frame header + N bytes + close.
//
// Auth layers, outermost to innermost:
//  1. nftables on the host: only CP-box source IP can SYN to :18048
//  2. TLS terminates here (PT_VSOCK_RPC_TLS_CERT/_KEY)
//  3. Optional mTLS — when PT_VSOCK_RPC_CLIENT_CA is set, the client must
//     present a cert signed by that CA, verified by ClientAuth=Require
//  4. Bearer ADMIN_TOKEN
//  5. Sandbox-id allowlist (sbx_<ulid>, no path tricks)
func startVsockRPCProxy(addr string) {
	// vsock-rpc auth secret (CP→host). Prefer a dedicated PT_VSOCK_RPC_TOKEN so a
	// host no longer needs the shared ADMIN_TOKEN at all (that token doubled as
	// the host→CP super-credential — a compromised host could impersonate the
	// fleet). Falls back to ADMIN_TOKEN during migration. Must equal the CP's
	// PT_VSOCK_PROXY_TOKEN.
	expectedToken := strings.TrimSpace(os.Getenv("PT_VSOCK_RPC_TOKEN"))
	if expectedToken == "" {
		expectedToken = strings.TrimSpace(os.Getenv("ADMIN_TOKEN"))
	}
	if expectedToken == "" {
		log.Fatalf("[vsock-rpc] PT_VSOCK_RPC_TOKEN or ADMIN_TOKEN must be set when PT_VSOCK_RPC_LISTEN is set")
	}
	certFile := os.Getenv("PT_VSOCK_RPC_TLS_CERT")
	keyFile := os.Getenv("PT_VSOCK_RPC_TLS_KEY")
	if certFile == "" || keyFile == "" {
		log.Fatalf("[vsock-rpc] PT_VSOCK_RPC_TLS_CERT and _KEY must be set — refusing to serve cleartext")
	}

	// FAA: a self-signed host cert must be a CA (basicConstraints CA:TRUE) to act
	// as its own trust anchor — the CP pins host certs in a CA bundle and verifies
	// the served cert against it. A self-signed CA:FALSE cert fails that check
	// (x509 code 18 "self-signed certificate"), so the CP's reachability probe
	// rejects it and SILENTLY excludes this host from scheduling. waw-3 shipped a
	// CA:FALSE cert and went undetected for ~3 weeks. Catch it loudly at boot so
	// the misconfig can never recur silently — regenerate with `-addext
	// basicConstraints=critical,CA:TRUE` (same key) and refresh the CP's CA bundle.
	if pemBytes, err := os.ReadFile(certFile); err == nil {
		if blk, _ := pem.Decode(pemBytes); blk != nil {
			if leaf, perr := x509.ParseCertificate(blk.Bytes); perr == nil {
				selfSigned := leaf.CheckSignatureFrom(leaf) == nil
				if selfSigned && !leaf.IsCA {
					log.Printf("[vsock-rpc] *** MISCONFIG: TLS cert %s is self-signed but basicConstraints CA:FALSE — the CP pins host certs as trust anchors, so it will be REJECTED (x509 self-signed-certificate) and THIS HOST EXCLUDED FROM SCHEDULING. Regenerate with CA:TRUE. ***", certFile)
				}
			}
		}
	}

	// mTLS: when PT_VSOCK_RPC_CLIENT_CA is set we require the caller to
	// present a client cert signed by that CA. We use VerifyClientCertIfGiven
	// off — we want hard-required. This is layer 3 of the defence stack
	// (firewall → TLS server cert → client cert → bearer).
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile := os.Getenv("PT_VSOCK_RPC_CLIENT_CA"); caFile != "" {
		caPEM, err := os.ReadFile(caFile)
		if err != nil {
			log.Fatalf("[vsock-rpc] read client CA %s: %v", caFile, err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(caPEM) {
			log.Fatalf("[vsock-rpc] no PEM certs in client CA %s", caFile)
		}
		tlsCfg.ClientCAs = pool
		tlsCfg.ClientAuth = tls.RequireAndVerifyClientCert
		log.Printf("[vsock-rpc] mTLS enabled, client certs verified against %s", caFile)
	}

	// Shared bearer + sandbox-id gate. Uses constant-time comparison so a
	// remote attacker can't byte-by-byte recover the token via response-time
	// differential. Allowed methods are caller-supplied so the PTY upgrade
	// path can use GET while RPC paths stay POST-only.
	expectedHeader := []byte("Bearer " + expectedToken)
	checkAuthM := func(w http.ResponseWriter, r *http.Request, prefix string, allowed ...string) (string, bool) {
		ok := false
		for _, m := range allowed {
			if r.Method == m {
				ok = true
				break
			}
		}
		if !ok {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return "", false
		}
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, expectedHeader) != 1 {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("bad token"))
			return "", false
		}
		sandboxID := strings.TrimPrefix(r.URL.Path, prefix)
		if !strings.HasPrefix(sandboxID, "sbx_") || strings.ContainsAny(sandboxID, "/.") {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("bad sandbox id"))
			return "", false
		}
		return sandboxID, true
	}
	checkAuth := func(w http.ResponseWriter, r *http.Request, prefix string) (string, bool) {
		return checkAuthM(w, r, prefix, http.MethodPost)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock-rpc/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuth(w, r, "/v1/vsock-rpc/")
		if !ok {
			return
		}
		// Per-request absolute read deadline, replacing the server-wide
		// ReadTimeout (see the http.Server literal below for why: that field
		// throttled every write_file upload to ~1 MiB/s on a 128 MiB body).
		// execVsockDeadline matches the vsock backstop set on conn below, so
		// a slow-but-progressing client body is never cut off ahead of the
		// guest-side connection it is feeding.
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(execVsockDeadline))
		refuseTooLarge := func() {
			http.Error(w, fmt.Sprintf("vsock-rpc: request body exceeds %d bytes — refused whole, never truncated", vsockRPCMaxRequestBytes),
				http.StatusRequestEntityTooLarge)
		}
		frame, request, err := readWriteFileFrame(r.Body)
		if errors.Is(err, errVsockRPCRequestTooLarge) {
			refuseTooLarge()
			return
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		// Non-file RPCs keep the buffered request/reply wire. Read the rest of
		// the body to the cap + 1 before dialing so an oversized one is refused
		// whole with 413 and never reaches the guest cut short.
		var body []byte
		if request == nil {
			tail, err := io.ReadAll(io.LimitReader(r.Body, int64(vsockRPCMaxRequestBytes-len(frame))+1))
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if len(frame)+len(tail) > vsockRPCMaxRequestBytes {
				refuseTooLarge()
				return
			}
			body = append(frame, tail...)
		}

		// The reply cap this call asked for (an org allowed exec output past
		// 16 MiB, vsockrpc_largereply.go).
		maxReply, namedCap := requestedReplyCap(r.Header)

		gate := guestGateFor(sandboxID)
		gate.enter()
		defer gate.leave()
		// A guest restored seconds ago with exec priority: its scope outranks the
		// host's background work while this RPC runs (exec_priority.go).
		defer holdExecPriority(sandboxID)()
		conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			http.Error(w, fmt.Sprintf("vsock dial: %v", err), http.StatusBadGateway)
			return
		}
		defer conn.Close()
		go func() { <-r.Context().Done(); _ = conn.Close() }()
		// Backstop only — the CP owns the per-request deadline (it aborts at
		// the caller's timeout_ms + 2s). This just stops a wedged guest from
		// pinning the connection forever.
		//
		// It was 60s, which silently overrode every longer exec: the API
		// accepts timeout_ms up to 300000 (sandboxes.ts ExecBody), the OpenAPI
		// schema, the MCP server and docs/exec.md all advertise 300s, and the
		// guest honours whatever it is given — but this deadline cut the
		// connection at 60s regardless. Every exec in the 60–300s band was
		// admitted and then guaranteed to fail, and the 504 the CP returned
		// quoted a deadline nothing had actually waited for. Worse, the guest
		// kept running and completed the work; only its stdout/exit_code were
		// destroyed, with no retention on this path.
		//
		// 305s = the advertised 300s cap + slack, so the backstop can only fire
		// after the CP's own abort. The sibling file-read handler below has used
		// 300s since it was written, and the PTY path sets no deadline at all,
		// so a long-lived connection is well within what this process handles.
		conn.SetDeadline(time.Now().Add(execVsockDeadline))
		if request != nil {
			reply, err := relayWriteFileUploadFrame(conn, frame, *request, r.Body)
			if err != nil {
				http.Error(w, fmt.Sprintf("vsock write_file upload: %v", err), http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Pt-Sandbox", sandboxID)
			_, _ = w.Write(reply)
			return
		}
		if _, err := conn.Write(body); err != nil {
			http.Error(w, fmt.Sprintf("vsock write: %v", err), http.StatusBadGateway)
			return
		}
		if err := relayFramedReply(w, conn, sandboxID, maxReply, namedCap, largeStreams); err != nil {
			// A large frame cut after its 200: abort the connection, so the
			// control plane reads a short body, never a reply that looks whole.
			log.Printf("[vsock-rpc] %s: %v", sandboxID, err)
			panic(http.ErrAbortHandler)
		}
	})

	// Stream path — for read_file. The agent's reply is one framed-JSON ack
	// (ok/size/mode) followed by `size` raw bytes followed by socket close.
	// We don't need to parse the frame here; we just pipe everything we read
	// from the vsock conn back to the HTTP response body, flushing as we go.
	// Cap the total bytes piped at MAX_READ_FILE_BYTES so a misbehaving guest
	// can't fill our pipe.
	const maxReadFileBytes = 256 * 1024 * 1024
	mux.HandleFunc("/v1/vsock-rpc-stream/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuth(w, r, "/v1/vsock-rpc-stream/")
		if !ok {
			return
		}
		// Same per-request deadline as /v1/vsock-rpc/ above; this request's
		// body is tiny (the JSON frame) but the response body it streams
		// back can run long, so bound the read side explicitly rather than
		// relying on the removed server-wide ReadTimeout.
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(execVsockDeadline))
		body, err := io.ReadAll(io.LimitReader(r.Body, 1*1024*1024)) // request side is tiny — just the JSON RPC frame
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		gate := guestGateFor(sandboxID)
		gate.enter()
		defer gate.leave()
		conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			http.Error(w, fmt.Sprintf("vsock dial: %v", err), http.StatusBadGateway)
			return
		}
		defer conn.Close()
		// The client may disconnect before the guest produces its framed ack or
		// file bytes. Closing the vsock unblocks io.Copy immediately instead of
		// retaining it until the 300s file backstop.
		go func() { <-r.Context().Done(); _ = conn.Close() }()
		conn.SetDeadline(time.Now().Add(300 * time.Second)) // big files
		if _, err := conn.Write(body); err != nil {
			http.Error(w, fmt.Sprintf("vsock write: %v", err), http.StatusBadGateway)
			return
		}
		// The control plane asked for a gzip-encoded payload (vsockrpc_gzip.go).
		if wantsPayloadGzip(r.Header) {
			if err := relayReadFileGzip(w, conn, sandboxID, maxReadFileBytes); err != nil {
				// Cut, never ended cleanly: the control plane and the client must
				// read a short body, not a complete-looking gzip member.
				log.Printf("[vsock-rpc-stream] %s: %v", sandboxID, err)
				panic(http.ErrAbortHandler)
			}
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Pt-Sandbox", sandboxID)
		w.WriteHeader(http.StatusOK)
		flusher, _ := w.(http.Flusher)
		// Pipe vsock → HTTP body. io.CopyN with a LimitReader caps it at the
		// max read size. The agent closes the socket after sending size bytes,
		// which surfaces as io.EOF here — that's the normal happy-path end.
		// Include the 4-byte frame prefix and bounded acknowledgement in the
		// transport cap. The previous +4 limit truncated a valid exact-256MiB
		// file after its acknowledgement bytes had already consumed the budget.
		n, copyErr := io.Copy(w, io.LimitReader(conn, int64(maxReadFileBytes)+4+maxWriteFileHeaderBytes))
		if flusher != nil {
			flusher.Flush()
		}
		if copyErr != nil && copyErr != io.EOF {
			log.Printf("[vsock-rpc-stream] %s: copied %d B, err=%v", sandboxID, n, copyErr)
		}
	})

	// Bidirectional pipe for the in-VM PTY. The CP's browser-terminal handler
	// can't reach the in-VM agent directly (it's vsock-only and the CP isn't on
	// the host bridge), so the CP opens a TLS connection HERE, sends an HTTP
	// Upgrade with `Upgrade: aec-pty`, and from the 101 response onwards we
	// hijack the TCP socket and pipe raw bytes between it and the in-VM agent's
	// PTY mode (op=pty handshake first). This replaces the broken
	// `Bun.connect("10.42.x.x:18047")` path the CP used before — that hung
	// forever because invm-agent only listens on AF_VSOCK now.
	mux.HandleFunc("/v1/vsock-rpc-pty/", func(w http.ResponseWriter, r *http.Request) {
		sandboxID, ok := checkAuthM(w, r, "/v1/vsock-rpc-pty/", http.MethodGet)
		if !ok {
			return
		}
		if !strings.EqualFold(r.Header.Get("Upgrade"), "aec-pty") {
			http.Error(w, "expected Upgrade: aec-pty", http.StatusUpgradeRequired)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		clientConn, brw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer clientConn.Close()

		gate := guestGateFor(sandboxID)
		gate.enter()
		defer gate.leave()
		vsockConn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
		if err != nil {
			_, _ = brw.Writer.WriteString("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
			brw.Writer.Flush()
			return
		}
		defer vsockConn.Close()

		// Send the in-VM agent's `pty` handshake (4-byte BE length + JSON).
		hb := ptyRequest(r.URL.Query())
		hdr := make([]byte, 4)
		binary.BigEndian.PutUint32(hdr, uint32(len(hb)))
		if _, err := vsockConn.Write(hdr); err != nil {
			return
		}
		if _, err := vsockConn.Write(hb); err != nil {
			return
		}

		// Tell the client the upgrade is done. After this, the connection is
		// raw bidirectional bytes — no more HTTP framing.
		if _, err := brw.Writer.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: aec-pty\r\nConnection: Upgrade\r\n\r\n"); err != nil {
			return
		}
		if err := brw.Writer.Flush(); err != nil {
			return
		}

		// Drain anything brw already buffered (the in-VM agent's pty ack JSON
		// arrives almost immediately after the handshake; we want it out of
		// the bufio reader and into the client).
		// NOTE: brw is the buffered reader/writer for clientConn. Reads from
		// brw.Reader come from the CLIENT, not the vsock. So nothing extra
		// to drain here. Move on to bidi copy.

		relayPTY(clientConn, brw.Reader, vsockConn)
	})

	// Volume gateway (vol_gateway.go): file access to volumes with no
	// sandbox, same bearer, plus a per-request signed grant.
	mux.HandleFunc("/v1/vol-gw/", volGatewayHTTP(expectedHeader))

	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		TLSConfig:         tlsCfg,
		ReadHeaderTimeout: 5 * time.Second,
		// No server-wide ReadTimeout: it applied to the entire request body
		// read as one absolute deadline, so a 128 MiB write_file upload had
		// to sustain ~1 MiB/s average throughput or the request failed
		// outright regardless of guest health. Each handler below sets its
		// own per-request deadline via http.NewResponseController instead,
		// sized to execVsockDeadline (305s) to match the vsock backstop
		// already in place on the guest connection.
		IdleTimeout: 90 * time.Second,
	}
	log.Printf("[vsock-rpc] proxy listening on %s (TLS, bearer-auth, cert=%s)", addr, certFile)
	if err := srv.ListenAndServeTLS(certFile, keyFile); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[vsock-rpc] ListenAndServeTLS: %v", err)
	}
}

// ptyRelayDrain is how long the direction still open may run once the other
// has finished. The invm-agent ends its side of a PTY the moment either
// direction does, so trailing output (the last prompt after the user closes the
// tab) arrives in milliseconds. A guest that ignores the EOF and never closes,
// or a client that never closes after the guest did, used to hold the handler,
// two descriptors and two goroutines until the VM stopped, one set per terminal
// opened. Atomic (nanoseconds) only so a test can change it while an earlier
// relay goroutine is still winding down; production never writes it.
var ptyRelayDrainNs atomic.Int64

func init() { ptyRelayDrainNs.Store(int64(10 * time.Second)) }

func ptyRelayDrain() time.Duration { return time.Duration(ptyRelayDrainNs.Load()) }

// relayPTY pumps raw bytes between the hijacked client and the guest's PTY with
// HALF-close semantics: when one side stops sending, that direction is
// half-closed so the other end can flush trailing output (e.g. shell prompt +
// last few PTY bytes after the user closes their terminal tab). Full close on
// either side dropped in-flight output. Both sides are *net.UnixConn /
// *net.TCPConn (or hijacked TLS conn) and CloseWrite is supported by both.
//
// It returns once both directions have ended, and the survivor gets
// ptyRelayDrain to do so: then both conns are past their deadline, its copy
// fails, and the caller closes both.
func relayPTY(clientConn net.Conn, fromClient io.Reader, vsockConn net.Conn) {
	halfCloseWrite := func(c net.Conn) {
		if cw, ok := c.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
		} else {
			_ = c.Close()
		}
	}
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(vsockConn, fromClient)
		halfCloseWrite(vsockConn)
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(clientConn, vsockConn)
		halfCloseWrite(clientConn)
		done <- struct{}{}
	}()
	// Wait for BOTH directions to terminate before returning. Otherwise the
	// deferred vsockConn.Close()/clientConn.Close() at the HandlerFunc tail
	// kicks the survivor mid-stream. The survivor's reads and writes, on both
	// conns, are bounded from the moment the first one ends.
	<-done
	drain := time.Now().Add(ptyRelayDrain())
	_ = vsockConn.SetDeadline(drain)
	_ = clientConn.SetDeadline(drain)
	<-done
}

type writeFileUploadHeader struct {
	Op   string `json:"op"`
	Path string `json:"path"`
	Size int64  `json:"size"`
}

// errVsockRPCRequestTooLarge marks a request whose frame header, or whose
// write_file header plus declared payload, exceeds vsockRPCMaxRequestBytes. The
// handler answers it with 413 before dialing the guest.
var errVsockRPCRequestTooLarge = errors.New("vsock-rpc: request exceeds the proxy cap")

// readWriteFileFrame consumes only the bounded framed request header. A
// non-write frame is returned intact so /v1/vsock-rpc keeps its old behavior.
func readWriteFileFrame(body io.Reader) ([]byte, *writeFileUploadHeader, error) {
	var prefix [4]byte
	if _, err := io.ReadFull(body, prefix[:]); err != nil {
		return nil, nil, err
	}
	n := binary.BigEndian.Uint32(prefix[:])
	if n == 0 {
		return nil, nil, fmt.Errorf("invalid rpc header length %d", n)
	}
	if int64(n) > int64(vsockRPCMaxRequestBytes-4) {
		return nil, nil, errVsockRPCRequestTooLarge
	}
	raw := make([]byte, n)
	if _, err := io.ReadFull(body, raw); err != nil {
		return nil, nil, err
	}
	frame := append(prefix[:], raw...)
	var request writeFileUploadHeader
	if err := json.Unmarshal(raw, &request); err != nil {
		return frame, nil, nil
	}
	if request.Op != "write_file" {
		return frame, nil, nil
	}
	if n > maxWriteFileHeaderBytes {
		return nil, nil, fmt.Errorf("write_file header too large")
	}
	if request.Path == "" || request.Size < 0 {
		return nil, nil, fmt.Errorf("invalid write_file request")
	}
	// The declared payload is the body the relay will copy; refuse it up front
	// rather than stream part of it and leave the guest waiting on the tail.
	if request.Size > maxWriteFileBytes || int64(len(frame))+request.Size > int64(vsockRPCMaxRequestBytes) {
		return nil, nil, errVsockRPCRequestTooLarge
	}
	return frame, &request, nil
}

func relayWriteFileUploadFrame(conn net.Conn, frame []byte, request writeFileUploadHeader, body io.Reader) ([]byte, error) {
	if err := writeAll(conn, frame); err != nil {
		return nil, fmt.Errorf("write guest header: %w", err)
	}
	copied, copyErr := io.CopyN(conn, body, request.Size)
	if copyErr == nil {
		return readWriteFileUploadReply(conn)
	}
	// A guest can reject the destination and close before our payload write.
	// Its queued refusal is more useful than EPIPE, but cannot turn an unsent
	// payload into success. Body-read failures still return immediately.
	var writeErr *net.OpError
	if errors.As(copyErr, &writeErr) && writeErr.Op == "write" &&
		(errors.Is(copyErr, syscall.EPIPE) || errors.Is(copyErr, syscall.ECONNRESET)) {
		reply, err := readWriteFileUploadReply(conn)
		ack := struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}{OK: true} // Missing/null ok must not rescue a failed upload.
		if err == nil && json.Unmarshal(reply[4:], &ack) == nil && !ack.OK && ack.Error != "" {
			return reply, nil
		}
	}
	return nil, fmt.Errorf("copy write_file payload (%d/%d): %w", copied, request.Size, copyErr)
}

// Uses the connection's existing deadline and the same bounded frame on both
// the successful upload and early-refusal paths.
func readWriteFileUploadReply(conn net.Conn) ([]byte, error) {
	var replyPrefix [4]byte
	if _, err := io.ReadFull(conn, replyPrefix[:]); err != nil {
		return nil, fmt.Errorf("read guest acknowledgement length: %w", err)
	}
	replyLen := binary.BigEndian.Uint32(replyPrefix[:])
	if replyLen > maxWriteFileHeaderBytes {
		return nil, fmt.Errorf("oversized guest acknowledgement %d", replyLen)
	}
	reply := make([]byte, 4+int(replyLen))
	copy(reply, replyPrefix[:])
	if _, err := io.ReadFull(conn, reply[4:]); err != nil {
		return nil, fmt.Errorf("read guest acknowledgement: %w", err)
	}
	return reply, nil
}

func writeAll(writer io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := writer.Write(data)
		if n > 0 {
			data = data[n:]
		}
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
	}
	return nil
}
