// cache-agent serves a disposable regional cache for immutable encoded CAS
// chunks. It is deliberately provider and disk neutral: any local filesystem
// (SATA SSD, NVMe, or HDD) can back PT_CACHE_ROOT.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
)

const (
	defaultListen        = "127.0.0.1:8082"
	defaultRoot          = "/var/lib/platinum-cache/chunks"
	defaultTokenFile     = "/etc/platinum/cache-agent.token"
	defaultMaxObject     = int64(2 << 20)
	defaultHighWatermark = 0.80
	defaultLowWatermark  = 0.70
	defaultPutWorkers    = 32
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	token, err := readTokenFile(envOr("PT_CACHE_BEARER_TOKEN_FILE", defaultTokenFile))
	if err != nil {
		return err
	}
	capacity, err := requiredInt64("PT_CACHE_CAPACITY_BYTES")
	if err != nil {
		return err
	}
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
	store, err := regionalcache.NewStore(regionalcache.StoreConfig{
		Root:           envOr("PT_CACHE_ROOT", defaultRoot),
		CapacityBytes:  capacity,
		MaxObjectBytes: maxObject,
		HighWatermark:  high,
		LowWatermark:   low,
	}, func(_ context.Context, sha string, encoded []byte) error {
		return cas.VerifyEncodedChunk(sha, encoded)
	})
	if err != nil {
		return err
	}
	cacheServer, err := regionalcache.NewServer(regionalcache.ServerConfig{
		Store: store, BearerToken: token, MaxConcurrentPuts: workers,
	})
	if err != nil {
		return err
	}
	httpServer := &http.Server{
		Addr:              envOr("PT_CACHE_LISTEN", defaultListen),
		Handler:           cacheServer.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	errCh := make(chan error, 1)
	go func() {
		log.Printf("cache-agent listening addr=%s capacity_bytes=%d", httpServer.Addr, capacity)
		errCh <- httpServer.ListenAndServe()
	}()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return httpServer.Shutdown(shutdownCtx)
	}
}

func readTokenFile(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("read cache bearer token file: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("cache bearer token file must not be a symbolic link")
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("cache bearer token file must be a regular file")
	}
	if info.Mode().Perm()&0o077 != 0 {
		return "", errors.New("cache bearer token file must not be accessible by group or other users")
	}
	if info.Size() > 4096 {
		return "", errors.New("cache bearer token file is too large")
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read cache bearer token file: %w", err)
	}
	token := strings.TrimSpace(string(contents))
	if token == "" {
		return "", errors.New("cache bearer token file is empty")
	}
	return token, nil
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
