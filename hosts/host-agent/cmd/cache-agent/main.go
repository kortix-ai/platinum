// cache-agent serves a disposable regional cache for immutable encoded CAS
// chunks. It is provider and disk neutral: any local filesystem can back it.
package main

import (
	"bytes"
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
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

const (
	defaultListen        = "127.0.0.1:8082"
	defaultRoot          = "/var/lib/platinum-cache/chunks"
	defaultNodeKeyFile   = "/etc/platinum/cache-node-api-key"
	defaultGrantKeysFile = "/var/lib/platinum-cache-agent/cache-grant-public-keys.json"
	// A capacity raise adopted from the control plane has to survive a
	// restart. Without this record the process would boot back at the
	// environment floor and the store's startup trim would evict the raised
	// cache down to the OLD low watermark — hundreds of gigabytes of refill
	// traffic to undo an operator's deliberate increase. Same service-writable
	// directory as the grant keyring.
	defaultCapacityStateFile = "/var/lib/platinum-cache-agent/capacity-bytes"
	defaultMaxObject         = int64(2 << 20)
	defaultHighWatermark     = 0.80
	defaultLowWatermark      = 0.70
	defaultDataWorkers       = 640
	defaultGetWorkers        = 512
	defaultPutWorkers        = 32
	// A PUT that finds every write slot busy waits this long for one before it
	// is refused. Comfortably under the producer's 2 s fill budget, so the
	// caller is still waiting when the slot arrives. Set
	// PT_CACHE_PUT_SLOT_WAIT_MS=0 to restore the instant refusal.
	defaultPutSlotWaitMS = 1000
	defaultIndexMemory   = regionalcache.DefaultIndexMemoryBytes
	defaultMaxIndex      = int(defaultIndexMemory / regionalcache.FileStoreV1EstimatedBytesPerEntry)
)

var agentVersion = "dev"

// Injectable so the capacity clamp can be driven deterministically in tests;
// production always measures the real filesystem.
var filesystemTotalBytes = regionalcache.FilesystemTotalBytes

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	legacyStatic, err := booleanEnv("PT_CACHE_LEGACY_STATIC")
	if err != nil {
		return err
	}
	var token string
	if tokenPath := strings.TrimSpace(os.Getenv("PT_CACHE_BEARER_TOKEN_FILE")); tokenPath != "" {
		if !legacyStatic {
			return errors.New("PT_CACHE_BEARER_TOKEN_FILE requires PT_CACHE_LEGACY_STATIC=1")
		}
		token, err = readTokenFile(tokenPath)
		if err != nil {
			return err
		}
	} else if legacyStatic {
		return errors.New("PT_CACHE_LEGACY_STATIC=1 requires PT_CACHE_BEARER_TOKEN_FILE")
	}

	grantVerifier, grantKeyringFile, err := grantVerifierAndPathFromEnv()
	if err != nil {
		return err
	}
	capacity, err := requiredInt64("PT_CACHE_CAPACITY_BYTES")
	if err != nil {
		return err
	}
	cacheRoot := envOr("PT_CACHE_ROOT", defaultRoot)
	capacityStateFile := envOr("PT_CACHE_CAPACITY_STATE_FILE", defaultCapacityStateFile)
	capacity = bootCapacityBytes(capacity, capacityStateFile, cacheRoot, filesystemTotalBytes)
	maxObject, err := int64Env("PT_CACHE_MAX_OBJECT_BYTES", defaultMaxObject)
	if err != nil {
		return err
	}
	high, err := floatEnv("PT_CACHE_HIGH_WATERMARK", defaultHighWatermark)
	if err != nil {
		return err
	}
	low, err := floatEnv("PT_CACHE_LOW_WATERMARK", defaultLowWatermark)
	if err != nil {
		return err
	}
	workers, err := intEnv("PT_CACHE_MAX_CONCURRENT_PUTS", defaultPutWorkers)
	if err != nil {
		return err
	}
	putSlotWaitMS, err := nonNegativeIntEnv("PT_CACHE_PUT_SLOT_WAIT_MS", defaultPutSlotWaitMS)
	if err != nil {
		return err
	}
	getWorkers, err := intEnv("PT_CACHE_MAX_CONCURRENT_GETS", defaultGetWorkers)
	if err != nil {
		return err
	}
	dataWorkers, err := intEnv("PT_CACHE_MAX_CONCURRENT_DATA_REQUESTS", defaultDataWorkers)
	if err != nil {
		return err
	}
	maxIndexEntries, err := intEnv("PT_CACHE_MAX_INDEX_ENTRIES", defaultMaxIndex)
	if err != nil {
		return err
	}
	maxIndexMemoryBytes, err := int64Env("PT_CACHE_INDEX_MEMORY_BYTES", defaultIndexMemory)
	if err != nil {
		return err
	}
	control, err := controlPlaneConfigFromEnv()
	if err != nil {
		return err
	}
	if control != nil {
		control.grantKeyringFile = grantKeyringFile
		// A later capacity push must satisfy the same reachable-budget
		// invariant as the value the agent booted with. Keep the parsed values
		// here rather than re-reading the environment in the heartbeat loop.
		control.highWatermark = high
		control.maxObjectBytes = maxObject
	}
	if legacyStatic && (grantVerifier != nil || control != nil) {
		return errors.New("legacy static bearer mode cannot be combined with signed grants or control-plane supervision")
	}
	if !legacyStatic && (grantVerifier == nil || control == nil) {
		return errors.New("signed mode requires both a grant verifier and control-plane supervision")
	}

	listenAddr := envOr("PT_CACHE_LISTEN", defaultListen)
	tlsConfig, certFile, keyFile, err := dataPlaneTLSConfig(listenAddr)
	if err != nil {
		return err
	}
	metricsAddr := envOr("PT_CACHE_METRICS_LISTEN", "127.0.0.1:9092")
	if !isLoopbackListen(metricsAddr) {
		return errors.New("PT_CACHE_METRICS_LISTEN must use a concrete loopback address")
	}

	// Bind the loopback administration listener before scanning a potentially
	// multi-million-file cache. systemd and the installer can now distinguish a
	// live scanner from a dead/restart-looping process, while /readyz remains
	// fail-closed until the index is complete and policy authorizes serving.
	startup := &startupStatus{progress: regionalcache.StartupProgress{Phase: "configuring"}}
	switcher := &swappableHandler{startup: startup}
	metricsListener, err := net.Listen("tcp", metricsAddr)
	if err != nil {
		return fmt.Errorf("cache-agent local metrics listen: %w", err)
	}
	metricsServer := &http.Server{
		Addr: metricsAddr, Handler: switcher, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	errCh := make(chan error, 2)
	go func() {
		log.Printf("cache-agent local administration listening addr=%s", metricsAddr)
		err := metricsServer.Serve(metricsListener)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			stop()
		}
		errCh <- err
	}()
	closeMetrics := func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = metricsServer.Shutdown(shutdownCtx)
	}

	store, err := regionalcache.NewStore(regionalcache.StoreConfig{
		Context:             ctx,
		Root:                cacheRoot,
		CapacityBytes:       capacity,
		MaxObjectBytes:      maxObject,
		HighWatermark:       high,
		LowWatermark:        low,
		MaxIndexEntries:     maxIndexEntries,
		MaxIndexMemoryBytes: maxIndexMemoryBytes,
		OnStartupProgress: func(progress regionalcache.StartupProgress) {
			startup.set(progress)
			_ = notifySystemd(fmt.Sprintf("STATUS=Indexing cache: phase=%s files=%d entries=%d bytes=%d", progress.Phase, progress.FilesSeen, progress.EntriesIndexed, progress.BytesIndexed))
			log.Printf("cache-agent store startup phase=%s files_seen=%d entries=%d bytes=%d entries_evicted=%d elapsed=%s complete=%t error=%q",
				progress.Phase, progress.FilesSeen, progress.EntriesIndexed, progress.BytesIndexed,
				progress.EntriesEvicted, progress.Elapsed.Round(time.Millisecond), progress.Complete, progress.Error)
		},
	}, func(_ context.Context, sha string, encoded []byte) error {
		if handled, err := regionalcache.VerifyVolFrame(sha, encoded, cas.VerifyEncodedChunk); handled {
			return err
		}
		return cas.VerifyEncodedChunk(sha, encoded)
	})
	if err != nil {
		closeMetrics()
		select {
		case serveErr := <-errCh:
			if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
				return serveErr
			}
		default:
		}
		return err
	}
	cacheServer, err := regionalcache.NewServer(regionalcache.ServerConfig{
		Store: store, BearerToken: token, LegacyStaticMode: legacyStatic,
		GrantVerifier: grantVerifier, MaxConcurrentData: dataWorkers,
		MaxConcurrentGets: getWorkers, MaxConcurrentPuts: workers,
		PutSlotWait: time.Duration(putSlotWaitMS) * time.Millisecond,
	})
	if err != nil {
		closeMetrics()
		return err
	}

	// The budget has to fit the disk it is written against. Every other check
	// on that is upstream — the installer measures, the control plane clamps a
	// raise, adoption refuses a push bigger than the filesystem — and all of
	// them can be right while the node still boots with an environment file
	// that says 3.8 TB against a 100 GB root, because the environment value is
	// the one number nothing downstream validates.
	//
	// A node in that state does not fail. It fills the filesystem it is on,
	// including the OS's, and the first symptom is a box that will not boot.
	// So it refuses to serve, loudly, and keeps heartbeating: refusing without
	// heartbeating is a node that has disappeared, which tells an operator
	// nothing about why.
	if refusal := serveRefusalForBudget(cacheRoot, capacity, high, maxObject, store.Stats().MinFreeBytes, filesystemTotalBytes); refusal != "" {
		log.Printf("cache-agent refusing to serve: %s", refusal)
		cacheServer.RefuseServing(refusal)
	}

	// Answered once at startup as well as on every heartbeat, so the reason is
	// in the journal from the first second rather than five seconds later — and
	// so a legacy static node, which has no heartbeat, still stops serving.
	if control != nil {
		if err := control.storage.verify(); err != nil {
			log.Printf("cache-agent refusing to serve: %v", err)
			cacheServer.SetServeData(false)
		}
	} else if err := storageGuardFromEnv().verify(); err != nil {
		log.Printf("cache-agent refusing to serve: %v", err)
		cacheServer.SetServeData(false)
	}

	var background sync.WaitGroup
	if control != nil {
		control.startup = startup
		cacheServer.SetServeData(false)
		background.Add(1)
		go func() {
			defer background.Done()
			control.run(ctx, cacheServer, store)
		}()
		background.Add(1)
		go func() {
			defer background.Done()
			control.runLiveset(ctx, store)
		}()
	}
	background.Add(1)
	go func() {
		defer background.Done()
		runStoreReconciler(ctx, store)
	}()
	background.Add(1)
	go func() {
		defer background.Done()
		runDiskProbe(ctx, store)
	}()
	switcher.set(cacheServer.Handler())
	httpServer := &http.Server{
		Addr: listenAddr, Handler: cacheServer.Handler(), TLSConfig: tlsConfig,
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	dataListener, err := net.Listen("tcp", listenAddr)
	if err != nil {
		cacheServer.SetServeData(false)
		stop()
		closeMetrics()
		background.Wait()
		return fmt.Errorf("cache-agent data listen: %w", err)
	}
	go func() {
		log.Printf("cache-agent listening addr=%s tls=%t capacity_bytes=%d", httpServer.Addr, certFile != "", capacity)
		if certFile != "" {
			errCh <- httpServer.ServeTLS(dataListener, certFile, keyFile)
			return
		}
		errCh <- httpServer.Serve(dataListener)
	}()
	background.Add(1)
	go func() {
		defer background.Done()
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			if cacheServer.Ready() {
				if err := notifySystemd("READY=1\nSTATUS=Regional cache ready"); err != nil {
					log.Printf("cache-agent systemd readiness notification failed: %v", err)
				}
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	var runErr error
	select {
	case serveErr := <-errCh:
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			runErr = serveErr
		}
	case <-ctx.Done():
	}
	cacheServer.SetServeData(false)
	_ = notifySystemd("STOPPING=1\nSTATUS=Regional cache stopping")
	stop()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	shutdownErrors := make(chan error, 2)
	go func() { shutdownErrors <- metricsServer.Shutdown(shutdownCtx) }()
	go func() { shutdownErrors <- httpServer.Shutdown(shutdownCtx) }()
	for i := 0; i < 2; i++ {
		if shutdownErr := <-shutdownErrors; shutdownErr != nil && runErr == nil {
			runErr = shutdownErr
		}
	}
	backgroundDone := make(chan struct{})
	go func() {
		background.Wait()
		close(backgroundDone)
	}()
	select {
	case <-backgroundDone:
	case <-shutdownCtx.Done():
		if runErr == nil {
			runErr = shutdownCtx.Err()
		}
	}
	return runErr
}

// diskProbeEvery paces the probe of an unhealthy disk: three good probes
// (regionalcache's hysteresis) bring it back in about 30 s.
const diskProbeEvery = 10 * time.Second

// runDiskProbe lets an unhealthy disk recover without traffic: a node
// depooled for it gets no PUTs, the only other way back (Store.ProbeDisk).
func runDiskProbe(ctx context.Context, store *regionalcache.Store) {
	ticker := time.NewTicker(diskProbeEvery)
	defer ticker.Stop()
	healthy := true
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := store.ProbeDisk() // a no-op on a healthy disk
			if now && !healthy {
				log.Printf("cache-agent disk healthy again after probes")
			}
			healthy = now
		}
	}
}

func runStoreReconciler(ctx context.Context, store *regionalcache.Store) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			reconciled, err := store.ReconcileSome(ctx, 1_000)
			if err != nil && !errors.Is(err, context.Canceled) {
				log.Printf("cache-agent bounded filesystem reconciliation failed: %v", err)
			} else if reconciled > 0 {
				log.Printf("cache-agent reconciled %d stale filesystem index entries", reconciled)
			}
		}
	}
}

type startupStatus struct {
	mu       sync.RWMutex
	progress regionalcache.StartupProgress
}

func notifySystemd(state string) error {
	socket := os.Getenv("NOTIFY_SOCKET")
	if socket == "" {
		return nil
	}
	if strings.IndexByte(state, 0) >= 0 {
		return errors.New("systemd notification contains NUL")
	}
	if strings.HasPrefix(socket, "@") {
		socket = "\x00" + socket[1:]
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: socket, Net: "unixgram"})
	if err != nil {
		return err
	}
	defer conn.Close()
	_, err = conn.Write([]byte(state))
	return err
}

// scanSeconds is the wall time the cold index scan took, once it completed. 0
// while the scan is still running or when nothing has reported yet, which the
// control plane reads as "not measured".
func (s *startupStatus) scanSeconds() float64 {
	if s == nil {
		return 0
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.progress.Complete {
		return 0
	}
	return s.progress.Elapsed.Seconds()
}

func (s *startupStatus) set(progress regionalcache.StartupProgress) {
	s.mu.Lock()
	s.progress = progress
	s.mu.Unlock()
}

func (s *startupStatus) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	s.mu.RLock()
	progress := s.progress
	s.mu.RUnlock()
	switch r.URL.Path {
	case "/healthz":
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "starting\n")
	case "/readyz":
		http.Error(w, "not ready", http.StatusServiceUnavailable)
	case "/startupz":
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(progress)
	case "/metrics":
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = fmt.Fprintf(w, "platinum_regional_cache_startup_files_seen %d\nplatinum_regional_cache_startup_entries_indexed %d\nplatinum_regional_cache_startup_bytes_indexed %d\nplatinum_regional_cache_startup_ready 0\n", progress.FilesSeen, progress.EntriesIndexed, progress.BytesIndexed)
	default:
		http.NotFound(w, r)
	}
}

type swappableHandler struct {
	mu      sync.RWMutex
	handler http.Handler
	startup *startupStatus
}

func (s *swappableHandler) set(handler http.Handler) {
	s.mu.Lock()
	s.handler = handler
	s.mu.Unlock()
}

func (s *swappableHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/startupz" {
		s.startup.serveHTTP(w, r)
		return
	}
	s.mu.RLock()
	handler := s.handler
	s.mu.RUnlock()
	if handler == nil {
		s.startup.serveHTTP(w, r)
		return
	}
	handler.ServeHTTP(w, r)
}

func dataPlaneTLSConfig(listenAddr string) (*tls.Config, string, string, error) {
	certFile := strings.TrimSpace(os.Getenv("PT_CACHE_TLS_CERT_FILE"))
	keyFile := strings.TrimSpace(os.Getenv("PT_CACHE_TLS_KEY_FILE"))
	clientCAFile := strings.TrimSpace(os.Getenv("PT_CACHE_TLS_CLIENT_CA_FILE"))
	if (certFile == "") != (keyFile == "") {
		return nil, "", "", errors.New("PT_CACHE_TLS_CERT_FILE and PT_CACHE_TLS_KEY_FILE must be set together")
	}
	if !isLoopbackListen(listenAddr) && certFile == "" {
		return nil, "", "", errors.New("a non-loopback PT_CACHE_LISTEN requires PT_CACHE_TLS_CERT_FILE and PT_CACHE_TLS_KEY_FILE")
	}
	if clientCAFile != "" && certFile == "" {
		return nil, "", "", errors.New("PT_CACHE_TLS_CLIENT_CA_FILE requires server TLS")
	}
	if certFile == "" {
		return nil, "", "", nil
	}
	if err := validateSecretFile(certFile, 1<<20, false); err != nil {
		return nil, "", "", fmt.Errorf("PT_CACHE_TLS_CERT_FILE: %w", err)
	}
	if err := validateSecretFile(keyFile, 1<<20, true); err != nil {
		return nil, "", "", fmt.Errorf("PT_CACHE_TLS_KEY_FILE: %w", err)
	}
	if _, err := tls.LoadX509KeyPair(certFile, keyFile); err != nil {
		return nil, "", "", fmt.Errorf("cache TLS key pair: %w", err)
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if clientCAFile != "" {
		pool, err := certPoolFromFile(clientCAFile)
		if err != nil {
			return nil, "", "", fmt.Errorf("PT_CACHE_TLS_CLIENT_CA_FILE: %w", err)
		}
		config.ClientCAs = pool
		config.ClientAuth = tls.RequireAndVerifyClientCert
	}
	return config, certFile, keyFile, nil
}

func isLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func grantVerifierFromEnv() (*regionalcache.GrantVerifier, error) {
	verifier, _, err := grantVerifierAndPathFromEnv()
	return verifier, err
}

func grantVerifierAndPathFromEnv() (*regionalcache.GrantVerifier, string, error) {
	path := strings.TrimSpace(os.Getenv("PT_CACHE_GRANT_PUBLIC_KEYRING_FILE"))
	region := strings.TrimSpace(os.Getenv("PT_CACHE_REGION"))
	if path == "" {
		if _, err := os.Lstat(defaultGrantKeysFile); err == nil {
			path = defaultGrantKeysFile
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, "", fmt.Errorf("inspect cache grant public keyring: %w", err)
		}
	}
	if path == "" && region == "" {
		return nil, "", nil
	}
	if path == "" || region == "" {
		return nil, "", errors.New("PT_CACHE_GRANT_PUBLIC_KEYRING_FILE and PT_CACHE_REGION must be set together")
	}
	raw, err := readGrantKeyringFile(path)
	if err != nil {
		return nil, "", fmt.Errorf("read cache grant public keyring: %w", err)
	}
	keys, _, err := regionalcache.DecodeGrantPublicKeyRing(raw)
	if err != nil {
		return nil, "", err
	}
	verifier, err := regionalcache.NewGrantVerifier(keys, region)
	if err != nil {
		return nil, "", err
	}
	return verifier, path, nil
}

type controlPlaneConfig struct {
	base              *url.URL
	nodeID, key       string
	client            *http.Client
	grantKeyringFile  string
	cacheRoot         string
	capacityStateFile string
	filesystemTotal   func(string) (int64, error)
	highWatermark     float64
	maxObjectBytes    int64
	// Re-proves, on every heartbeat, that the filesystem this node was sized
	// against is still the one the installer formatted. Nil on a shared-
	// directory node, which never claimed a whole filesystem.
	storage        *storageGuard
	lastGuardError string
	// startup is the index scan's own progress, so a beat can report how long
	// the cold scan took. At 3.5 TB resident that is minutes, and it is the
	// number the deploy timeout has to be set from.
	startup                   *startupStatus
	now                       func() time.Time
	interval, failClosedAfter time.Duration
	// lastInsight is when the content profile last reached the control
	// plane. It rides one beat in insightEvery, not all of them.
	lastInsight time.Time
	// gc is the runtime's GC cost and heap headroom (runtimestats.go). Nil in
	// tests that build a config by hand; the beat then omits those fields.
	gc *gcPressure
	// peers is the region's ring with a grant bound to this node, from the
	// heartbeat; self is this node's endpoint as the ring names it.
	peers *regionalcache.Manager
	self  atomic.Pointer[string]
	// What the last completed replication pass ran against (liveset loop
	// goroutine only).
	lastReplKey string
	lastReplAt  time.Time
}

// The content profile is a sample, not a scan, but it is still ~100 KB of
// JSON: once every few minutes is enough for an hours-scale picture.
const (
	insightEvery      = 5 * time.Minute
	insightSampleSize = 4096
	insightShipSize   = 512
)

var cacheNodeIDPattern = regexp.MustCompile(`^cache_[A-Za-z0-9_-]{8,80}$`)

var (
	errAuthenticatedHeartbeatInvalid  = errors.New("authenticated control-plane heartbeat is invalid")
	errControlPlaneCredentialRejected = errors.New("control-plane rejected cache-node credential")
)

func controlPlaneConfigFromEnv() (*controlPlaneConfig, error) {
	rawURL := strings.TrimSpace(os.Getenv("PT_CACHE_CONTROL_PLANE_URL"))
	nodeID := strings.TrimSpace(os.Getenv("PT_CACHE_NODE_ID"))
	keyFile := strings.TrimSpace(os.Getenv("PT_CACHE_CONTROL_PLANE_API_KEY_FILE"))
	if keyFile == "" && (rawURL != "" || nodeID != "") {
		keyFile = defaultNodeKeyFile
	}
	if rawURL == "" && nodeID == "" && keyFile == "" {
		return nil, nil
	}
	if rawURL == "" || nodeID == "" || keyFile == "" {
		return nil, errors.New("PT_CACHE_CONTROL_PLANE_URL, PT_CACHE_NODE_ID, and PT_CACHE_CONTROL_PLANE_API_KEY_FILE must be set together")
	}
	base, err := validateControlPlaneURL(rawURL)
	if err != nil {
		return nil, err
	}
	if !cacheNodeIDPattern.MatchString(nodeID) {
		return nil, errors.New("PT_CACHE_NODE_ID has invalid format")
	}
	key, err := readTokenFile(keyFile)
	if err != nil {
		return nil, fmt.Errorf("read cache control-plane API key: %w", err)
	}
	client, err := controlPlaneHTTPClient()
	if err != nil {
		return nil, err
	}
	return &controlPlaneConfig{
		base: base, nodeID: nodeID, key: key, client: client, now: time.Now,
		cacheRoot:         envOr("PT_CACHE_ROOT", defaultRoot),
		capacityStateFile: envOr("PT_CACHE_CAPACITY_STATE_FILE", defaultCapacityStateFile),
		storage:           storageGuardFromEnv(),
		filesystemTotal:   filesystemTotalBytes,
		interval:          5 * time.Second, failClosedAfter: 30 * time.Second,
		peers: regionalcache.NewManager(nil), gc: newGCPressure(),
	}, nil
}

func validateControlPlaneURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, errors.New("PT_CACHE_CONTROL_PLANE_URL must be an http(s) origin without credentials, path, query, or fragment")
	}
	if u.Scheme == "http" {
		host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return nil, errors.New("plain HTTP control plane must use a literal loopback IP; use HTTPS for every remote control plane")
		}
	}
	return u, nil
}

func controlPlaneHTTPClient() (*http.Client, error) {
	caFile := strings.TrimSpace(os.Getenv("PT_CACHE_CONTROL_PLANE_CA_FILE"))
	certFile := strings.TrimSpace(os.Getenv("PT_CACHE_CONTROL_PLANE_CLIENT_CERT_FILE"))
	keyFile := strings.TrimSpace(os.Getenv("PT_CACHE_CONTROL_PLANE_CLIENT_KEY_FILE"))
	if (certFile == "") != (keyFile == "") {
		return nil, errors.New("PT_CACHE_CONTROL_PLANE_CLIENT_CERT_FILE and PT_CACHE_CONTROL_PLANE_CLIENT_KEY_FILE must be set together")
	}
	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile != "" {
		pool, err := certPoolFromFile(caFile)
		if err != nil {
			return nil, fmt.Errorf("PT_CACHE_CONTROL_PLANE_CA_FILE: %w", err)
		}
		config.RootCAs = pool
	}
	if certFile != "" {
		if err := validateSecretFile(certFile, 1<<20, false); err != nil {
			return nil, fmt.Errorf("PT_CACHE_CONTROL_PLANE_CLIENT_CERT_FILE: %w", err)
		}
		if err := validateSecretFile(keyFile, 1<<20, true); err != nil {
			return nil, fmt.Errorf("PT_CACHE_CONTROL_PLANE_CLIENT_KEY_FILE: %w", err)
		}
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			return nil, fmt.Errorf("control-plane TLS key pair: %w", err)
		}
		config.Certificates = []tls.Certificate{cert}
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = config
	return &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: rejectControlPlaneRedirect}, nil
}

func rejectControlPlaneRedirect(_ *http.Request, _ []*http.Request) error {
	return http.ErrUseLastResponse
}

func certPoolFromFile(path string) (*x509.CertPool, error) {
	if err := validateSecretFile(path, 1<<20, false); err != nil {
		return nil, err
	}
	pemBytes, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	// A configured CA file is an explicit trust pin. Inheriting system roots
	// here would let a publicly trusted certificate bypass that enrollment pin.
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("file does not contain a valid certificate")
	}
	return pool, nil
}

func (c *controlPlaneConfig) run(ctx context.Context, server *regionalcache.Server, store *regionalcache.Store) {
	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()
	lastSuccess := time.Time{}
	lastDecision := false
	beat := func() {
		allow, err := c.heartbeat(ctx, server, store)
		if err == nil {
			lastSuccess = c.now()
			if allow != lastDecision {
				log.Printf("cache-agent control plane serve_data=%t", allow)
			}
			lastDecision = allow
			server.SetServeData(allow)
			return
		}
		if errors.Is(err, errAuthenticatedHeartbeatInvalid) || errors.Is(err, errControlPlaneCredentialRejected) {
			if lastDecision {
				log.Printf("cache-agent control-plane authorization or policy rejected; serve_data=false")
			}
			lastDecision = false
			server.SetServeData(false)
			log.Printf("cache-agent control-plane heartbeat failed: %v", err)
			return
		}
		if lastSuccess.IsZero() || c.now().Sub(lastSuccess) >= c.failClosedAfter {
			if lastDecision {
				log.Printf("cache-agent control plane stale; serve_data=false")
			}
			lastDecision = false
			server.SetServeData(false)
		}
		log.Printf("cache-agent control-plane heartbeat failed: %v", err)
	}
	beat()
	for {
		select {
		case <-ctx.Done():
			server.SetServeData(false)
			return
		case <-ticker.C:
			beat()
		}
	}
}

func (c *controlPlaneConfig) heartbeat(ctx context.Context, server *regionalcache.Server, store *regionalcache.Store) (bool, error) {
	st, sm := store.Stats(), server.Metrics()
	heartbeat := map[string]any{
		"used_bytes": st.UsedBytes, "object_count": st.Entries, "hit_count": sm.Hits,
		"miss_count": sm.Misses, "eviction_count": st.Evictions,
		"error_count": sm.Errors, "filesystem_available_bytes": st.FilesystemAvailableBytes,
		// The write path's own numbers. rejected_count is the umbrella; the
		// three beside it say which refusal it was, and client_abort_count is
		// the traffic that was never this node's to answer for.
		"rejected_count": sm.Rejected, "put_rejected_slots_count": sm.RejectedPutSlots,
		"put_rejected_verify_count":   sm.RejectedPutVerify,
		"put_rejected_capacity_count": sm.RejectedPutCapacity,
		// The subset of capacity refusals that were the FILESYSTEM running out
		// rather than this node spending its budget. Non-zero here on a node
		// well under its capacity is the whole diagnosis.
		"put_rejected_floor_count": sm.RejectedPutFloor,
		"client_abort_count":       sm.ClientAborts,
		"physical_reserved_bytes":  st.PhysicalReservedBytes, "disk_healthy": st.DiskHealthy,
		// Inodes are the dimension a byte budget cannot see: a cache of small
		// objects can exhaust them with terabytes free, and the ENOSPC that
		// follows is indistinguishable from a failing disk. Both are 0 on a
		// filesystem that does not account inodes, so the control plane reads
		// 0 as "unknown". min_free_bytes is the floor the store will not
		// spend, so a ceiling can be computed against reachable bytes.
		"filesystem_free_inodes":  st.FilesystemFreeInodes,
		"filesystem_total_inodes": st.FilesystemTotalInodes,
		"min_free_bytes":          st.MinFreeBytes,
		// Non-empty when the filesystem, not the configuration, set the index
		// limit. A node running a much smaller index than its operator asked
		// for is otherwise only visible as an unexplained low object count.
		"index_limited_by": st.IndexLimitedBy,
		// How long the cold index scan took. The deploy's readiness wait is
		// set from this, and at multi-terabyte fill it is the difference
		// between a rolling deploy and a fleet-wide timeout.
		"startup_scan_seconds": c.startup.scanSeconds(),
		// A node that has latched a local refusal keeps beating precisely so
		// this reaches an operator. A node that refused AND went quiet is
		// indistinguishable from one that died.
		"serve_refusal": server.LocalRefusal(),
		"agent_version": agentVersion,
		// The capacity this node is ACTUALLY running at. The control plane
		// keeps it as node_capacity_bytes so drift between the registry row
		// and node reality is observable instead of silent.
		"capacity_bytes": st.CapacityBytes,
	}
	if c.gc != nil {
		for k, v := range c.gc.fields() {
			heartbeat[k] = v
		}
	}
	// The SIZE of the filesystem holding the cache, alongside its free space.
	// On a node that owns its whole filesystem the control plane bounds a
	// capacity raise by this instead of by 70% of what is free — the cache's
	// own bytes are not free, and a disk the cache already owns has nobody to
	// leave the other 30% for. Absent when it cannot be measured; the control
	// plane then keeps the conservative ceiling.
	if c.filesystemTotal != nil && c.cacheRoot != "" {
		if total, err := c.filesystemTotal(c.cacheRoot); err == nil && total > 0 {
			heartbeat["filesystem_total_bytes"] = total
		}
	}
	// The post-boot half of the whole-filesystem claim. A node that no longer
	// owns the filesystem it was sized against must not serve from it — but it
	// must still heartbeat, because the reason is the only thing that turns
	// "this node went dark" into something an operator can act on.
	//
	// storage_guard_mount is sent UNCONDITIONALLY whenever the guard is armed,
	// not only when it fails: with only an error field, "guard passing" and
	// "guard was never armed" are the same beat, and deleting one line from
	// cache-agent.env silently disarms the check while whole-filesystem
	// capacity stays in force. The control plane refuses to serve a
	// whole-filesystem node whose beat does not carry this.
	guardErr := ""
	if c.storage.armed() {
		heartbeat["storage_guard_mount"] = c.storage.mount
		if err := c.storage.verify(); err != nil {
			guardErr = err.Error()
			if runes := []rune(guardErr); len(runes) > 500 {
				guardErr = string(runes[:500])
			}
			heartbeat["storage_guard_error"] = guardErr
		}
	}
	if guardErr != c.lastGuardError {
		if guardErr == "" {
			log.Printf("cache-agent storage check passed; serve_data follows the control plane again")
		} else {
			log.Printf("cache-agent refusing to serve: %s", guardErr)
		}
		c.lastGuardError = guardErr
	}
	if st.LastDiskError != "" {
		runes := []rune(st.LastDiskError)
		if len(runes) > 500 {
			runes = runes[:500]
		}
		heartbeat["last_disk_error"] = string(runes)
	}
	sendInsight := c.lastInsight.IsZero() || c.now().Sub(c.lastInsight) >= insightEvery
	if sendInsight {
		ins := store.Insight(insightSampleSize, insightShipSize)
		heartbeat["insight"] = map[string]any{
			"profile":      ins,
			"bytes_stored": sm.BytesStored, "bytes_served": sm.BytesServed,
			"puts": sm.Puts, "gets": sm.Gets,
		}
	}
	body, err := json.Marshal(heartbeat)
	if err != nil {
		return false, err
	}
	endpoint := strings.TrimRight(c.base.String(), "/") + "/internal/cache-nodes/" + url.PathEscape(c.nodeID) + "/heartbeat"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Authorization", "Bearer "+c.key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return false, err
	}
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return false, fmt.Errorf("%w: status=%d", errControlPlaneCredentialRejected, resp.StatusCode)
		}
		return false, fmt.Errorf("control plane returned %d", resp.StatusCode)
	}
	var decoded struct {
		ServeData     *bool           `json:"serve_data"`
		GrantKeyring  json.RawMessage `json:"grant_keyring"`
		CapacityBytes *int64          `json:"capacity_bytes"`
		Peers         *peerConfig     `json:"peers"`
		SelfEndpoint  string          `json:"self_endpoint"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil || decoded.ServeData == nil || len(decoded.GrantKeyring) == 0 {
		return false, fmt.Errorf("%w: response omitted serve_data or grant_keyring", errAuthenticatedHeartbeatInvalid)
	}
	if err := c.adoptGrantKeyring(decoded.GrantKeyring, server); err != nil {
		return false, fmt.Errorf("%w: %v", errAuthenticatedHeartbeatInvalid, err)
	}
	if sendInsight {
		c.lastInsight = c.now()
	}
	// Capacity is a budget, not a security control: a control plane that
	// pushes something unusable must not be able to turn this node dark, so a
	// refused adoption is logged and the heartbeat still stands.
	if decoded.CapacityBytes != nil {
		c.adoptCapacityBytes(*decoded.CapacityBytes, store)
	}
	// The ring only drives background replication; a malformed or absent
	// one stops that and nothing else.
	c.adoptPeers(decoded.Peers, decoded.SelfEndpoint)
	if guardErr != "" {
		return false, nil
	}
	return *decoded.ServeData, nil
}

// adoptCapacityBytes applies a control-plane capacity push under a monotonic
// max with a physical clamp:
//
//	effective = max(boot environment floor, persisted value, pushed value)
//
// bounded by the size of the filesystem the cache actually lives on. The max
// means a stale-lower control-plane row, or an operator's manual environment
// raise, can never shrink a running node; the clamp means the node enforces
// the one rule it can verify for itself (it cannot be bigger than its disk)
// while the 70%-of-free POLICY stays on the control-plane side.
func (c *controlPlaneConfig) adoptCapacityBytes(pushed int64, store *regionalcache.Store) {
	if pushed <= 0 || store == nil {
		return
	}
	current := store.Stats().CapacityBytes
	if pushed <= current {
		return
	}
	total, err := c.filesystemTotal(c.cacheRoot)
	if err != nil {
		log.Printf("cache-agent cannot measure %s to validate capacity_bytes=%d: %v", c.cacheRoot, pushed, err)
		return
	}
	if pushed > total {
		log.Printf("cache-agent refusing control-plane capacity_bytes=%d: %s holds only %d bytes", pushed, c.cacheRoot, total)
		return
	}
	if refusal := serveRefusalForBudget(c.cacheRoot, pushed, c.highWatermark, c.maxObjectBytes, store.Stats().MinFreeBytes, c.filesystemTotal); refusal != "" {
		log.Printf("cache-agent refusing control-plane capacity_bytes=%d: %s", pushed, refusal)
		return
	}
	if err := store.SetCapacityBytes(pushed); err != nil {
		log.Printf("cache-agent refusing control-plane capacity_bytes=%d: %v", pushed, err)
		return
	}
	log.Printf("cache-agent adopted capacity_bytes=%d from control plane (was %d)", pushed, current)
	if err := persistCapacityBytes(c.capacityStateFile, pushed); err != nil {
		// The raise is live either way; only its survival across a restart is
		// at stake, and that is worth saying out loud rather than swallowing.
		log.Printf("cache-agent could not persist capacity_bytes=%d: %v", pushed, err)
	}
}

// serveRefusalForBudget names the reason this node must not serve, or "" when
// the budget fits. The store holds resident objects at its high watermark, not
// at CapacityBytes, then needs room for one maximum-sized temporary object and
// the filesystem floor. That is the worst reachable physical state, so a
// whole-filesystem budget is safe when its high watermark leaves that headroom.
//
// Checking CapacityBytes + floor here would instead reject an installer plan
// which intentionally claims a whole dedicated filesystem and lets the store's
// high watermark reserve its working room. Conversely, omitting MaxObjectBytes
// would approve a node whose next temporary file can consume the floor.
//
// A filesystem that cannot be measured is not grounds to refuse. The gate
// exists to catch a number that is obviously wrong, not to make an unreadable
// statfs into an outage.
func serveRefusalForBudget(root string, capacity int64, highWatermark float64, maxObjectBytes, minFree int64, total func(string) (int64, error)) string {
	physical, err := total(root)
	if err != nil {
		log.Printf("cache-agent cannot measure %s to validate capacity_bytes=%d: %v", root, capacity, err)
		return ""
	}
	residentHighWatermarkBytes := int64(float64(capacity) * highWatermark)
	worstCaseBytes := residentHighWatermarkBytes + maxObjectBytes + minFree
	if physical <= 0 || worstCaseBytes <= physical {
		return ""
	}
	return fmt.Sprintf("high_watermark_bytes=%d plus max_object_bytes=%d plus min_free_bytes=%d exceeds the %d bytes %s holds (capacity_bytes=%d)", residentHighWatermarkBytes, maxObjectBytes, minFree, physical, root, capacity)
}

// bootCapacityBytes resolves the capacity NewStore is handed, applying the
// same max-with-clamp rule adoption uses. The environment value is the floor:
// a missing, unreadable or malformed state file degrades to it silently
// enough to keep the node bootable, and loudly enough to be diagnosable.
//
// The physical clamp applies to the ENVIRONMENT value too, not only the
// persisted one. Adoption clamps a control-plane push and this function used
// to clamp only the state file, which left the environment file — the one
// number a root operator edits by hand, and the one nothing else validates —
// as the single unclamped path into the store's budget.
func bootCapacityBytes(envCapacity int64, statePath, root string, total func(string) (int64, error)) int64 {
	physical, physicalErr := total(root)
	if physicalErr != nil {
		log.Printf("cache-agent cannot measure %s to validate capacity: %v", root, physicalErr)
	} else if physical > 0 && envCapacity > physical {
		// Clamp rather than refuse to boot. A node that will not start serves
		// nothing at all and cannot be told anything by the control plane,
		// whereas a clamped one serves a smaller cache and says why on every
		// beat. The boot gate above is what makes it loud.
		log.Printf("cache-agent clamping environment capacity_bytes=%d to %d, the size of %s", envCapacity, physical, root)
		envCapacity = physical
	}
	persisted, err := readPersistedCapacityBytes(statePath)
	if err != nil {
		log.Printf("cache-agent ignoring capacity state %s: %v", statePath, err)
		return envCapacity
	}
	if persisted <= envCapacity {
		return envCapacity
	}
	if physicalErr != nil {
		log.Printf("cache-agent cannot measure %s to validate persisted capacity_bytes=%d: %v", root, persisted, physicalErr)
		return envCapacity
	}
	if persisted > physical {
		log.Printf("cache-agent refusing persisted capacity_bytes=%d: %s holds only %d bytes", persisted, root, physical)
		return envCapacity
	}
	log.Printf("cache-agent booting at persisted capacity_bytes=%d (environment floor %d)", persisted, envCapacity)
	return persisted
}

// readPersistedCapacityBytes returns 0 when nothing has been recorded yet.
// Anything present but unusable is an error, so the caller can say why it
// fell back instead of silently treating corruption as "not configured".
func readPersistedCapacityBytes(path string) (int64, error) {
	if strings.TrimSpace(path) == "" {
		return 0, nil
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("inspect capacity state file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("capacity state file must be a regular file")
	}
	if info.Size() > 64 {
		return 0, fmt.Errorf("capacity state file is %d bytes", info.Size())
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, fmt.Errorf("read capacity state file: %w", err)
	}
	value, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("parse capacity state file: %w", err)
	}
	if value <= 0 || value > regionalcache.MaxSupportedCapacityBytes {
		return 0, fmt.Errorf("capacity state %d is outside 1..%d", value, regionalcache.MaxSupportedCapacityBytes)
	}
	return value, nil
}

// persistCapacityBytes writes the adopted capacity with the same atomic
// tmp -> chmod -> sync -> rename -> directory-sync discipline as the grant
// keyring, so a crash mid-write can never leave a half-written number that
// the next boot would parse as a smaller cache.
func persistCapacityBytes(path string, capacity int64) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("capacity state file is not configured")
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
			return errors.New("capacity state file must be a private regular file")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect capacity state file: %w", err)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create capacity state directory: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".capacity-bytes-*")
	if err != nil {
		return fmt.Errorf("create capacity state replacement: %w", err)
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		_ = tmp.Close()
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return fmt.Errorf("protect capacity state replacement: %w", err)
	}
	if _, err := tmp.Write([]byte(strconv.FormatInt(capacity, 10) + "\n")); err != nil {
		return fmt.Errorf("write capacity state replacement: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		return fmt.Errorf("sync capacity state replacement: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close capacity state replacement: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("install capacity state replacement: %w", err)
	}
	committed = true
	d, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("open capacity state directory: %w", err)
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return fmt.Errorf("sync capacity state directory: %w", err)
	}
	return nil
}

type heartbeatGrantKeyring struct {
	Purpose     string                         `json:"purpose"`
	ActiveKeyID string                         `json:"active_kid"`
	Keys        []regionalcache.GrantPublicKey `json:"keys"`
}

func (c *controlPlaneConfig) adoptGrantKeyring(raw json.RawMessage, server *regionalcache.Server) error {
	if strings.TrimSpace(c.grantKeyringFile) == "" {
		return errors.New("grant keyring file is not configured")
	}
	var incoming heartbeatGrantKeyring
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&incoming); err != nil {
		return fmt.Errorf("decode grant keyring: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("decode grant keyring: trailing data")
	}
	if incoming.Purpose != regionalcache.CacheGrantPurpose {
		return errors.New("grant keyring purpose mismatch")
	}
	canonical, err := json.Marshal(regionalcache.GrantPublicKeyRing{
		ActiveKeyID: incoming.ActiveKeyID,
		Keys:        incoming.Keys,
	})
	if err != nil {
		return fmt.Errorf("encode grant keyring: %w", err)
	}
	keys, _, err := regionalcache.DecodeGrantPublicKeyRing(string(canonical))
	if err != nil {
		return err
	}
	existing, err := readGrantKeyringFile(c.grantKeyringFile)
	if err != nil {
		return fmt.Errorf("read current grant keyring: %w", err)
	}
	if existing != string(canonical) {
		if err := persistGrantKeyring(c.grantKeyringFile, append(canonical, '\n')); err != nil {
			return err
		}
	}
	return server.ReplaceGrantVerifierKeys(keys)
}

func persistGrantKeyring(path string, contents []byte) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("inspect grant keyring file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Mode().Perm()&0o077 != 0 {
		return errors.New("grant keyring file must be a private regular file")
	}
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".cache-grant-public-keys-*")
	if err != nil {
		return fmt.Errorf("create grant keyring replacement: %w", err)
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		_ = tmp.Close()
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		return fmt.Errorf("protect grant keyring replacement: %w", err)
	}
	if _, err := tmp.Write(contents); err != nil {
		return fmt.Errorf("write grant keyring replacement: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		return fmt.Errorf("sync grant keyring replacement: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close grant keyring replacement: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("install grant keyring replacement: %w", err)
	}
	committed = true
	d, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("open grant keyring directory: %w", err)
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		return fmt.Errorf("sync grant keyring directory: %w", err)
	}
	return nil
}

func readOptionalTokenFile(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	return readTokenFile(path)
}

func readGrantKeyringFile(path string) (string, error) {
	if err := validateSecretFile(path, 64<<10, true); err != nil {
		return "", fmt.Errorf("read cache grant public keyring: %w", err)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read cache grant public keyring: %w", err)
	}
	if bytes.IndexByte(contents, 0) >= 0 {
		return "", errors.New("cache grant public keyring contains NUL")
	}
	raw := strings.TrimSpace(string(contents))
	if raw == "" {
		return "", errors.New("cache grant public keyring is empty")
	}
	return raw, nil
}

func readTokenFile(path string) (string, error) {
	if err := validateSecretFile(path, 4096, true); err != nil {
		return "", fmt.Errorf("read cache secret file: %w", err)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read cache secret file: %w", err)
	}
	raw := string(contents)
	if strings.ContainsRune(raw, '\x00') {
		return "", errors.New("cache secret file contains NUL")
	}
	raw = strings.TrimSuffix(raw, "\n")
	raw = strings.TrimSuffix(raw, "\r")
	if strings.ContainsAny(raw, "\r\n") {
		return "", errors.New("cache secret file must contain exactly one line")
	}
	if strings.TrimSpace(raw) != raw {
		return "", errors.New("cache secret file must not contain surrounding whitespace")
	}
	if strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return "", errors.New("cache secret file must contain one whitespace-free token")
	}
	if raw == "" {
		return "", errors.New("cache secret file is empty")
	}
	return raw, nil
}

func validateSecretFile(path string, maxBytes int64, private bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("must not be a symbolic link")
	}
	if !info.Mode().IsRegular() {
		return errors.New("must be a regular file")
	}
	if private && info.Mode().Perm()&0o077 != 0 {
		return errors.New("must not be accessible by group or other users")
	}
	if info.Size() <= 0 || info.Size() > maxBytes {
		return fmt.Errorf("size must be between 1 and %d bytes", maxBytes)
	}
	return nil
}

func booleanEnv(name string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "", "0", "false":
		return false, nil
	case "1", "true":
		return true, nil
	default:
		return false, fmt.Errorf("%s must be one of 1, true, 0, or false", name)
	}
}

func envOr(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

func requiredInt64(name string) (int64, error) {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return 0, fmt.Errorf("%s is required", name)
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", name)
	}
	return n, nil
}

func int64Env(name string, fallback int64) (int64, error) {
	if strings.TrimSpace(os.Getenv(name)) == "" {
		return fallback, nil
	}
	return requiredInt64(name)
}

func intEnv(name string, fallback int) (int, error) {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("%s must be a positive integer", name)
	}
	return n, nil
}

// nonNegativeIntEnv is intEnv for a knob where zero is a meaningful setting
// rather than a misconfiguration: PT_CACHE_PUT_SLOT_WAIT_MS=0 is the documented
// way to turn the bounded PUT admission wait back into an instant refusal
// without shipping a new binary.
func nonNegativeIntEnv(name string, fallback int) (int, error) {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("%s must be a non-negative integer", name)
	}
	return n, nil
}

func floatEnv(name string, fallback float64) (float64, error) {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return fallback, nil
	}
	n, err := strconv.ParseFloat(v, 64)
	if err != nil || n <= 0 || n > 1 {
		return 0, fmt.Errorf("%s must be greater than zero and no more than one", name)
	}
	return n, nil
}
