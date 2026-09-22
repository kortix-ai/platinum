package main

// JuiceFS host file gateway.
//
// Serves direct file operations on ONE JuiceFS volume's `live` directory from
// the already-mounted shared filesystem, so a client can upload, download and
// manage files without attaching the volume to a sandbox:
//
//	/v1/volume-files/<volume-id>/<op>?path=<rel>
//
// It rides the :18048 proxy and therefore its whole defence stack (nft
// allowlist, TLS, optional mTLS, bearer). The control plane is the only
// caller: it authorizes the organization, resolves the volume row, admits
// writers, and sends the owning organization and the filesystem namespace
// fingerprint in X-Pt-Org / X-Pt-Namespace. Nothing here trusts a caller path
// beyond "relative, normalized, below live": every operation resolves from a
// pinned descriptor of the live directory with openat2 RESOLVE_BENEATH |
// NO_SYMLINKS | NO_MAGICLINKS | NO_XDEV, so a sandbox that plants a symlink in
// the volume can never redirect a host-side read or write.

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const (
	// Uploads land in a hidden sibling first and are renamed over the target,
	// so a reader (or a sandbox) never observes a partially written file.
	juicefsGatewayTempPrefix = ".pt-upload-"
	// Abandoned temp files older than this are swept when their directory is
	// listed; a live upload renames its temp away long before.
	juicefsGatewayTempMaxAge = time.Hour
	// A multipart upload stages into one sparse file beside its target. The
	// control plane aborts expired sessions itself; this sweep only catches
	// what it could not reach, well past the longest session lifetime.
	juicefsGatewayMultipartPrefix = ".pt-mpu-"
	juicefsGatewayMultipartMaxAge = 25 * time.Hour
	// Idle deadline for both directions of a transfer, renewed before every
	// read and write: a large file over a slow link keeps going while bytes
	// move, and a stalled peer is cut after this long.
	juicefsGatewayIdle = 120 * time.Second
	// Concurrent gateway requests per host. A request over the budget is
	// refused with 503 so the control plane can try another host.
	juicefsGatewayMaxInflight = 64
	// A directory archive is enumerated before its first byte is sent so the
	// skipped-entry count can travel in a response header. Bound that list.
	juicefsGatewayArchiveMaxEntries = 100_000
	juicefsGatewayMaxPathBytes      = 1024
)

var juicefsGatewayNamespacePattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// juicefsGatewayError is the only error shape that leaves the gateway. The
// code is a stable machine token the control plane maps to its own public
// error; the message never carries a host path, mount root or tenant id.
type juicefsGatewayError struct {
	status int
	code   string
	msg    string
}

func (e *juicefsGatewayError) Error() string { return e.msg }

func gatewayErr(status int, code, msg string) error {
	return &juicefsGatewayError{status: status, code: code, msg: msg}
}

func writeGatewayJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeGatewayError(w http.ResponseWriter, err error) {
	var ge *juicefsGatewayError
	if !errors.As(err, &ge) {
		ge = &juicefsGatewayError{status: http.StatusInternalServerError, code: "io_error", msg: "file operation failed"}
	}
	writeGatewayJSON(w, ge.status, map[string]any{"error": ge.msg, "code": ge.code})
}

// juicefsFileGatewayCapability is advertised only from the healthy branch of
// addJuiceFSVolumeCapability. It additionally needs the :18048 listener (the
// only way to reach the gateway) and can be withdrawn by an operator without a
// redeploy.
func juicefsFileGatewayCapability() int {
	if !juicefsFileGatewaySupported {
		return 0
	}
	if os.Getenv("PT_VSOCK_RPC_LISTEN") == "" || os.Getenv("PT_JUICEFS_FILE_GATEWAY_DISABLED") == "1" {
		return 0
	}
	return juicefsFileGatewayWireVersion
}

// juicefsGatewayPathParts validates a caller-supplied volume-relative path.
// The empty path is the live root itself and is allowed only where an
// operation explicitly accepts it.
func juicefsGatewayPathParts(p string, allowRoot bool) ([]string, error) {
	if p == "" {
		if allowRoot {
			return nil, nil
		}
		return nil, gatewayErr(http.StatusBadRequest, "path_invalid", "path must not be empty")
	}
	if len(p) > juicefsGatewayMaxPathBytes || !utf8.ValidString(p) {
		return nil, gatewayErr(http.StatusBadRequest, "path_invalid", "path is too long or not valid UTF-8")
	}
	// The API addresses NFC paths only. A decomposed name (a tar entry from a
	// macOS producer, say) would land byte for byte and then be unreachable.
	if !norm.NFC.IsNormalString(p) {
		return nil, gatewayErr(http.StatusBadRequest, "path_invalid", "path is not NFC-normalized Unicode")
	}
	if err := validateSharedSubpath(p); err != nil {
		return nil, gatewayErr(http.StatusBadRequest, "path_unsafe", "path must be a normalized relative path without traversal")
	}
	parts := strings.Split(p, "/")
	for _, part := range parts {
		if len(part) > 255 {
			return nil, gatewayErr(http.StatusBadRequest, "path_invalid", "path component exceeds 255 bytes")
		}
		for _, r := range part {
			if r < 0x20 || r == 0x7f {
				return nil, gatewayErr(http.StatusBadRequest, "path_invalid", "path contains a control character")
			}
		}
		if strings.HasPrefix(part, juicefsGatewayTempPrefix) || strings.HasPrefix(part, juicefsGatewayMultipartPrefix) {
			return nil, gatewayErr(http.StatusBadRequest, "path_reserved", "path uses a reserved upload name")
		}
	}
	return parts, nil
}

// juicefsGatewayReadyCache remembers a positive readiness proof for a couple
// of seconds so a burst of small requests does not run the systemd/metadata
// health probes once per file. A negative result is never cached.
var juicefsGatewayReadyCache struct {
	sync.Mutex
	namespace string
	at        time.Time
}

func juicefsGatewayReady(c juicefsConfig, namespace string) error {
	juicefsGatewayReadyCache.Lock()
	fresh := juicefsGatewayReadyCache.namespace == namespace && time.Since(juicefsGatewayReadyCache.at) < 2*time.Second
	juicefsGatewayReadyCache.Unlock()
	if fresh {
		return nil
	}
	if err := juicefsReady(c, namespace); err != nil {
		return err
	}
	juicefsGatewayReadyCache.Lock()
	juicefsGatewayReadyCache.namespace, juicefsGatewayReadyCache.at = namespace, time.Now()
	juicefsGatewayReadyCache.Unlock()
	return nil
}

var juicefsGatewayOpMethods = map[string]string{
	"put":         http.MethodPut,
	"get":         http.MethodGet,
	"stat":        http.MethodGet,
	"list":        http.MethodGet,
	"mkdir":       http.MethodPost,
	"delete":      http.MethodDelete,
	"copy":        http.MethodPost,
	"move":        http.MethodPost,
	"archive-put": http.MethodPut,
	"archive-get": http.MethodGet,
	// Multipart uploads (wire version 2).
	"mpu-create":   http.MethodPost,
	"mpu-part":     http.MethodPut,
	"mpu-complete": http.MethodPost,
	"mpu-abort":    http.MethodDelete,
	// The /v2 volumes API (wire version 3).
	"volume-create": http.MethodPost,
	"volume-resize": http.MethodPost,
	"volume-delete": http.MethodDelete,
	"ls":            http.MethodGet,
	"read":          http.MethodGet,
	"rm":            http.MethodDelete,
	"cp":            http.MethodPost,
	"entries":       http.MethodPut,
	"part":          http.MethodPut,
	"close":         http.MethodPost,
	"abort":         http.MethodPost,
}

// juicefsFileGatewayHandler serves /v1/volume-files/<volume-id>/<op>.
func juicefsFileGatewayHandler(expectedHeader []byte) http.HandlerFunc {
	inflight := make(chan struct{}, juicefsGatewayMaxInflight)
	return func(w http.ResponseWriter, r *http.Request) {
		tail := strings.TrimPrefix(r.URL.Path, "/v1/volume-files/")
		parts := strings.Split(tail, "/")
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_request", "expected /v1/volume-files/<volume>/<op>"))
			return
		}
		volumeID, op := parts[0], parts[1]
		want, known := juicefsGatewayOpMethods[op]
		if !known {
			writeGatewayError(w, gatewayErr(http.StatusNotFound, "unknown_op", "unknown file operation"))
			return
		}
		if r.Method != want {
			w.Header().Set("Allow", want)
			writeGatewayError(w, gatewayErr(http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed"))
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), expectedHeader) != 1 {
			writeGatewayError(w, gatewayErr(http.StatusUnauthorized, "unauthorized", "bad token"))
			return
		}
		orgID := r.Header.Get("X-Pt-Org")
		namespace := r.Header.Get("X-Pt-Namespace")
		if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID}); err != nil {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid organization or volume identity"))
			return
		}
		if !juicefsGatewayNamespacePattern.MatchString(namespace) {
			writeGatewayError(w, gatewayErr(http.StatusBadRequest, "bad_identity", "invalid filesystem namespace"))
			return
		}
		if juicefsFileGatewayCapability() != juicefsFileGatewayWireVersion {
			writeGatewayError(w, gatewayErr(http.StatusServiceUnavailable, "gateway_disabled", "the file gateway is disabled on this host"))
			return
		}
		select {
		case inflight <- struct{}{}:
			defer func() { <-inflight }()
		default:
			writeGatewayError(w, gatewayErr(http.StatusServiceUnavailable, "gateway_busy", "the file gateway is at capacity on this host"))
			return
		}
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(juicefsGatewayIdle))
		_ = rc.SetWriteDeadline(time.Now().Add(juicefsGatewayIdle))
		r.Body = &juicefsGatewayIdleReader{ReadCloser: r.Body, rc: rc}
		w = &juicefsGatewayIdleWriter{ResponseWriter: w, rc: rc}
		c, err := juicefsConfigFromEnv()
		if err != nil {
			writeGatewayError(w, gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "JuiceFS is not configured on this host"))
			return
		}
		if err := juicefsGatewayReady(c, namespace); err != nil {
			writeGatewayError(w, gatewayErr(http.StatusServiceUnavailable, "host_unavailable", "JuiceFS storage on this host is not ready"))
			return
		}
		juicefsFileGatewayServe(w, r, c, orgID, volumeID, op)
	}
}

// juicefsGatewayIdleReader renews the connection's read deadline before
// every body read.
type juicefsGatewayIdleReader struct {
	io.ReadCloser
	rc *http.ResponseController
}

func (r *juicefsGatewayIdleReader) Read(p []byte) (int, error) {
	_ = r.rc.SetReadDeadline(time.Now().Add(juicefsGatewayIdle))
	return r.ReadCloser.Read(p)
}

// juicefsGatewayIdleWriter renews the connection's write deadline before
// every response write.
type juicefsGatewayIdleWriter struct {
	http.ResponseWriter
	rc *http.ResponseController
}

func (w *juicefsGatewayIdleWriter) Write(p []byte) (int, error) {
	_ = w.rc.SetWriteDeadline(time.Now().Add(juicefsGatewayIdle))
	return w.ResponseWriter.Write(p)
}
