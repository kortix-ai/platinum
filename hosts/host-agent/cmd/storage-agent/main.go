// storage-agent turns an enrolled box into a disposable, GET-only read
// accelerator in front of the authoritative Scaleway S3 object store.
//
// It is NOT an object store. It holds no authoritative state and no un-shipped
// write. Every write reaches the provider synchronously, exactly as it would
// without this process, and losing the whole node is a zero-data-loss event by
// construction (ADR-002).
package main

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
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	// The feature is opt-in and OFF by default. A host that has the unit
	// installed but has not opted in exits cleanly, so enabling and disabling
	// the accelerator is one line in one environment file and never a redeploy.
	enabled, err := booleanEnv("PT_STORAGE_NODE_ENABLED")
	if err != nil {
		return err
	}
	if !enabled {
		log.Printf("storage-agent disabled (PT_STORAGE_NODE_ENABLED is not 1); exiting without binding anything")
		return nil
	}

	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	store, err := newStore(cfg)
	if err != nil {
		return err
	}
	p, err := newProxy(cfg, store)
	if err != nil {
		return err
	}
	guard := storageGuardFromConfig(cfg)
	if err := guard.verify(); err != nil {
		// Never a reason not to start. A node that refuses to boot serves
		// nothing and can be told nothing; one that boots with caching off
		// proxies every read and says why on every beat.
		log.Printf("storage-agent disabling cache admission at boot: %v", err)
		store.DisableAdmission(err.Error())
	}
	cp, err := newControlPlane(cfg, p, store, guard)
	if err != nil {
		return err
	}

	adminListener, err := net.Listen("tcp", cfg.metricsListen)
	if err != nil {
		return fmt.Errorf("storage-agent local administration listen: %w", err)
	}
	adminServer := &http.Server{
		Handler: adminHandler(p, store), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 10 * time.Second,
		IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	dataListener, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		_ = adminListener.Close()
		return fmt.Errorf("storage-agent data listen: %w", err)
	}
	dataServer := &http.Server{
		Handler: p.Handler(), ReadHeaderTimeout: 15 * time.Second,
		// No WriteTimeout: a multi-gigabyte object must not be severed by a
		// clock this node owns, and every byte on this path is either the
		// provider's answer or on its way to the provider.
		IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10,
	}

	errCh := make(chan error, 2)
	go func() {
		log.Printf("storage-agent local administration listening addr=%s", cfg.metricsListen)
		errCh <- adminServer.Serve(adminListener)
	}()
	go func() {
		// TLS or not was already decided, and already refused where it had to
		// be: loadDataPlaneTLS parses the keypair at startup and will not let a
		// non-loopback listener reach this line without one. So there is no
		// fallback here — a nil certificate means the listener is loopback.
		if cfg.tlsCert != nil {
			dataServer.TLSConfig = &tls.Config{
				Certificates: []tls.Certificate{*cfg.tlsCert},
				MinVersion:   tls.VersionTLS12,
			}
			log.Printf("storage-agent listening scheme=https addr=%s root=%s capacity_bytes=%d upstream=%s cert_sha256=%s",
				cfg.listen, cfg.root, cfg.capacityBytes, cfg.upstreamEndpoint, cfg.tlsCertSHA256)
			// Both arguments empty: the certificate is already in TLSConfig,
			// re-reading the files here would re-open a key this process has
			// deliberately finished with.
			errCh <- dataServer.ServeTLS(dataListener, "", "")
			return
		}
		log.Printf("storage-agent listening scheme=http addr=%s root=%s capacity_bytes=%d upstream=%s",
			cfg.listen, cfg.root, cfg.capacityBytes, cfg.upstreamEndpoint)
		errCh <- dataServer.Serve(dataListener)
	}()

	var background sync.WaitGroup
	background.Add(2)
	go func() { defer background.Done(); cp.run(ctx) }()
	go func() { defer background.Done(); refreshLoop(ctx, store) }()
	_ = notifySystemd("READY=1\nSTATUS=Storage node proxying; cache generation pending")

	var runErr error
	select {
	case serveErr := <-errCh:
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			runErr = serveErr
		}
	case <-ctx.Done():
	}
	_ = notifySystemd("STOPPING=1\nSTATUS=Storage node stopping")
	stop()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = adminServer.Shutdown(shutdownCtx)
	_ = dataServer.Shutdown(shutdownCtx)
	done := make(chan struct{})
	go func() { background.Wait(); close(done) }()
	select {
	case <-done:
	case <-shutdownCtx.Done():
		if runErr == nil {
			runErr = shutdownCtx.Err()
		}
	}
	return runErr
}

func refreshLoop(ctx context.Context, s *store) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.refreshFilesystem()
		}
	}
}

// adminHandler is loopback-only. /readyz is the placement signal: a draining
// node reports itself unready so reads stop being routed to it, while the data
// plane keeps answering for anything still pointed at it. /healthz says only
// whether the process is alive, which is the question a watchdog asks.
func adminHandler(p *proxy, s *store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ok\n")
	})
	mux.HandleFunc("/readyz", func(w http.ResponseWriter, r *http.Request) {
		if p.Draining() {
			http.Error(w, "draining", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "ready\n")
	})
	mux.HandleFunc("/statusz", func(w http.ResponseWriter, r *http.Request) {
		st := s.Stats()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"agent_version": agentVersion, "generation": st.Generation,
			"capacity_bytes": st.CapacityBytes, "used_bytes": st.UsedBytes,
			"object_count": st.Entries, "free_bytes": st.FreeBytes,
			"admission_off": st.AdmissionOff, "draining": p.Draining(),
			"disk_healthy": st.DiskHealthy, "last_disk_error": st.LastDiskError,
		})
	})
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
		st := s.Stats()
		m := &p.metrics
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = fmt.Fprintf(w, `platinum_storage_node_hits_total %d
platinum_storage_node_misses_total %d
platinum_storage_node_bypass_total %d
platinum_storage_node_passthrough_total %d
platinum_storage_node_revalidations_total %d
platinum_storage_node_admitted_total %d
platinum_storage_node_admission_refused_total %d
platinum_storage_node_unauthorized_total %d
platinum_storage_node_upstream_failures_total %d
platinum_storage_node_not_immutable_total %d
platinum_storage_node_invalidations_total %d
platinum_storage_node_integrity_failures_total %d
platinum_storage_node_conditional_total %d
platinum_storage_node_out_of_scope_total %d
platinum_storage_node_evictions_total %d
platinum_storage_node_generation %d
platinum_storage_node_capacity_bytes %d
platinum_storage_node_used_bytes %d
platinum_storage_node_free_bytes %d
platinum_storage_node_objects %d
platinum_storage_node_draining %d
`, m.hits.Load(), m.misses.Load(), m.bypass.Load(), m.passThrough.Load(),
			m.revalidations.Load(), m.admitted.Load(), m.admitRefused.Load(),
			m.unauthorized.Load(), m.upstreamFail.Load(),
			m.notImmutable.Load(), m.invalidations.Load(), st.IntegrityFailures,
			m.conditional.Load(), m.outOfScope.Load(), st.Evictions,
			st.Generation, st.CapacityBytes, st.UsedBytes, st.FreeBytes, st.Entries,
			boolToInt(p.Draining()))
	})
	return mux
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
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
