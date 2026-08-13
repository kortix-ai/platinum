package regionalcache

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	hostEnabledEnv        = "PT_REGIONAL_CACHE_ENABLED"
	hostLegacyStaticEnv   = "PT_REGIONAL_CACHE_LEGACY_STATIC"
	hostEndpointsEnv      = "PT_REGIONAL_CACHE_ENDPOINTS"
	hostTokenFileEnv      = "PT_REGIONAL_CACHE_TOKEN_FILE"
	hostTokenValueEnv     = "PT_REGIONAL_CACHE_TOKEN"
	hostCAFileEnv         = "PT_REGIONAL_CACHE_CA_FILE"
	hostClientCertFileEnv = "PT_REGIONAL_CACHE_CLIENT_CERT_FILE"
	hostClientKeyFileEnv  = "PT_REGIONAL_CACHE_CLIENT_KEY_FILE"
)

// NewHostClientFromEnv builds the optional legacy static regional-cache client.
// The feature is dark unless both PT_REGIONAL_CACHE_ENABLED and the explicit
// migration switch PT_REGIONAL_CACHE_LEGACY_STATIC are true.
// Secrets are accepted from a root-readable regular file only; there is no
// bearer-token value configuration because process environments are routinely
// exposed by service diagnostics and crash tooling.
func NewHostClientFromEnv(getenv func(string) string) (*Client, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	enabled, err := parseExplicitEnabled(getenv(hostEnabledEnv))
	if err != nil {
		return nil, err
	}
	if !enabled {
		return nil, nil
	}
	legacy, err := parseBooleanEnv(hostLegacyStaticEnv, getenv(hostLegacyStaticEnv))
	if err != nil {
		return nil, err
	}
	if !legacy {
		return nil, fmt.Errorf("static cache credentials require %s=1; signed discovery is the default", hostLegacyStaticEnv)
	}
	if strings.TrimSpace(getenv(hostTokenValueEnv)) != "" {
		return nil, fmt.Errorf("%s is forbidden; use %s", hostTokenValueEnv, hostTokenFileEnv)
	}

	endpoints, err := parseWeightedEndpoints(getenv(hostEndpointsEnv))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", hostEndpointsEnv, err)
	}
	for _, endpoint := range endpoints {
		if err := validateHostEndpointTransport(endpoint.URL); err != nil {
			return nil, fmt.Errorf("%s: %w", hostEndpointsEnv, err)
		}
	}
	tokenPath := strings.TrimSpace(getenv(hostTokenFileEnv))
	if tokenPath == "" {
		return nil, fmt.Errorf("%s is required when regional cache is enabled", hostTokenFileEnv)
	}
	token, err := readHostSecretFile(tokenPath)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", hostTokenFileEnv, err)
	}

	httpClient, err := hostHTTPClient(
		strings.TrimSpace(getenv(hostCAFileEnv)),
		strings.TrimSpace(getenv(hostClientCertFileEnv)),
		strings.TrimSpace(getenv(hostClientKeyFileEnv)),
	)
	if err != nil {
		return nil, err
	}
	return NewClient(Config{
		Endpoints:   endpoints,
		BearerToken: token,
		HTTPClient:  httpClient,
	})
}

// NewHostManagerFromEnv preserves the legacy static endpoint/token as a
// fallback, but also permits discovery-only mode (enabled with neither static
// endpoint nor token). A half-configured static fallback remains an error.
func NewHostManagerFromEnv(getenv func(string) string) (*Manager, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	enabled, err := parseExplicitEnabled(getenv(hostEnabledEnv))
	if err != nil || !enabled {
		return nil, err
	}
	hasEndpoints := strings.TrimSpace(getenv(hostEndpointsEnv)) != ""
	hasToken := strings.TrimSpace(getenv(hostTokenFileEnv)) != ""
	if hasEndpoints != hasToken {
		return nil, fmt.Errorf("%s and %s must be set together for static fallback", hostEndpointsEnv, hostTokenFileEnv)
	}
	var static *Client
	if hasEndpoints {
		static, err = NewHostClientFromEnv(getenv)
		if err != nil {
			return nil, err
		}
	} else if strings.TrimSpace(getenv(hostTokenValueEnv)) != "" {
		return nil, fmt.Errorf("%s is forbidden; use signed discovery or %s", hostTokenValueEnv, hostTokenFileEnv)
	}
	if static != nil {
		return NewStaticManager(static), nil
	}
	return NewManager(nil), nil
}

// DynamicHTTPConfig reuses the validated static TLS/CA/mTLS transport policy
// for heartbeat-discovered endpoints without carrying any bearer credential.
func DynamicHTTPConfig(getenv func(string) string) (Config, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	httpClient, err := hostHTTPClient(strings.TrimSpace(getenv(hostCAFileEnv)), strings.TrimSpace(getenv(hostClientCertFileEnv)), strings.TrimSpace(getenv(hostClientKeyFileEnv)))
	if err != nil {
		return Config{}, err
	}
	return Config{HTTPClient: httpClient}, nil
}

func ValidateDynamicEndpoints(endpoints []Endpoint) error {
	for _, endpoint := range endpoints {
		if err := validateHostEndpointTransport(endpoint.URL); err != nil {
			return err
		}
	}
	return nil
}

func parseExplicitEnabled(raw string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "0", "false":
		return false, nil
	case "1", "true":
		return true, nil
	default:
		return false, fmt.Errorf("%s must be one of 1, true, 0, or false", hostEnabledEnv)
	}
}

func parseBooleanEnv(name, raw string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "0", "false":
		return false, nil
	case "1", "true":
		return true, nil
	default:
		return false, fmt.Errorf("%s must be one of 1, true, 0, or false", name)
	}
}

// parseWeightedEndpoints accepts comma-separated URL|weight entries. Weight is
// optional and defaults to one. A pipe is used because it cannot be confused
// with the scheme/port portion of an HTTP URL.
func parseWeightedEndpoints(raw string) ([]Endpoint, error) {
	parts := strings.Split(raw, ",")
	if strings.TrimSpace(raw) == "" {
		return nil, fmt.Errorf("at least one endpoint is required")
	}
	endpoints := make([]Endpoint, 0, len(parts))
	for i, part := range parts {
		fields := strings.Split(strings.TrimSpace(part), "|")
		if len(fields) > 2 || strings.TrimSpace(fields[0]) == "" {
			return nil, fmt.Errorf("entry %d must be URL or URL|weight", i+1)
		}
		weight := 1.0
		if len(fields) == 2 {
			parsed, err := strconv.ParseFloat(strings.TrimSpace(fields[1]), 64)
			if err != nil || parsed <= 0 || math.IsNaN(parsed) || math.IsInf(parsed, 0) {
				return nil, fmt.Errorf("entry %d has invalid weight", i+1)
			}
			weight = parsed
		}
		endpoints = append(endpoints, Endpoint{URL: strings.TrimSpace(fields[0]), Weight: weight})
	}
	return endpoints, nil
}

func readHostSecretFile(path string) (string, error) {
	if err := validateHostFile(path, 4096, true); err != nil {
		return "", err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	raw := string(b)
	if strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("file contains NUL")
	}
	// Permit one normal trailing line ending, but reject multiple logical
	// lines. This prevents accidental token concatenation while remaining
	// compatible with secret files written by printf/standard editors.
	raw = strings.TrimSuffix(raw, "\n")
	raw = strings.TrimSuffix(raw, "\r")
	if strings.ContainsAny(raw, "\r\n") {
		return "", fmt.Errorf("file must contain exactly one token line")
	}
	token := strings.TrimSpace(raw)
	if token == "" {
		return "", fmt.Errorf("file is empty")
	}
	return token, nil
}

// Plain HTTP is only safe on loopback. Every network-reachable cache endpoint
// must use HTTPS (and can additionally require a private CA and client cert).
func validateHostEndpointTransport(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("invalid endpoint")
	}
	if u.Scheme != "http" {
		return nil // NewClient performs the complete URL/scheme validation.
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil {
		return fmt.Errorf("plain HTTP endpoint %q must use a private/overlay IP; use HTTPS for DNS names", u.Hostname())
	}
	if ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("plain HTTP endpoint must use loopback; use HTTPS for network endpoints")
}

func isCGNAT(ip net.IP) bool {
	_, block, _ := net.ParseCIDR("100.64.0.0/10")
	return block.Contains(ip)
}

func hostHTTPClient(caFile, certFile, keyFile string) (*http.Client, error) {
	if (certFile == "") != (keyFile == "") {
		return nil, fmt.Errorf("%s and %s must be set together", hostClientCertFileEnv, hostClientKeyFileEnv)
	}
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if caFile != "" {
		if err := validateHostFile(caFile, 1<<20, false); err != nil {
			return nil, fmt.Errorf("%s: %w", hostCAFileEnv, err)
		}
		pem, err := os.ReadFile(caFile)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", hostCAFileEnv, err)
		}
		// An explicitly configured CA is a pin, not an extension of the host's
		// ambient trust store. This keeps cache enrollment scoped to the CA the
		// operator selected.
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("%s does not contain a valid certificate", hostCAFileEnv)
		}
		tlsConfig.RootCAs = pool
	}
	if certFile != "" {
		if err := validateHostFile(certFile, 1<<20, false); err != nil {
			return nil, fmt.Errorf("%s: %w", hostClientCertFileEnv, err)
		}
		if err := validateHostFile(keyFile, 1<<20, true); err != nil {
			return nil, fmt.Errorf("%s: %w", hostClientKeyFileEnv, err)
		}
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			return nil, fmt.Errorf("regional cache client certificate: %w", err)
		}
		tlsConfig.Certificates = []tls.Certificate{cert}
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = tlsConfig
	// A single materializer can issue 64 concurrent chunk operations. Go's
	// default of two idle connections per host would turn every resume into a
	// TCP/TLS handshake storm, while an unlimited pool would amplify a burst.
	transport.MaxIdleConns = 256
	transport.MaxIdleConnsPerHost = 128
	transport.MaxConnsPerHost = 128
	transport.IdleConnTimeout = 90 * time.Second
	return &http.Client{Transport: transport, CheckRedirect: rejectRedirect}, nil
}

func rejectRedirect(_ *http.Request, _ []*http.Request) error {
	return http.ErrUseLastResponse
}

func validateHostFile(path string, maxBytes int64, private bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("must be a regular, non-symlink file")
	}
	if private && info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("permissions must not grant group or other access")
	}
	if info.Size() <= 0 || info.Size() > maxBytes {
		return fmt.Errorf("size must be between 1 and %d bytes", maxBytes)
	}
	return nil
}
