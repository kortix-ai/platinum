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

// NewHostManagerFromEnv builds the regional cache Manager. It never returns a
// nil Manager. That used to be exactly what PT_REGIONAL_CACHE_ENABLED=1
// gated: nil unless explicitly on, which froze the nil-vs-non-nil decision at
// boot. A control-plane flag flip therefore did nothing on a host that had
// already booted with it off, so enabling L2 fleet-wide meant SSHing every
// compute host one at a time. A Manager with no static client and no dynamic
// client returns ErrDisabled from every call (GetVerified/Put/PutProducer
// below), which the CAS materializer already treats as an ordinary
// fall-through to S3 — so handing this Manager to every host regardless of
// local config is safe by construction. L2 is now granted per host per
// heartbeat by the control plane (hosts.regional_cache_enabled; empty
// endpoints means off), not by this env var.
//
// PT_REGIONAL_CACHE_ENABLED keeps exactly one job: an explicit 0/false is a
// LOCAL VETO the control plane can never override (Manager.VetoDynamic).
// Unset behaves like on for discovery purposes; it only still matters at "1"
// for opting into the legacy static endpoint/token fallback below, which
// keeps the same accidental-activation bar (both PT_REGIONAL_CACHE_ENABLED
// and PT_REGIONAL_CACHE_LEGACY_STATIC set) it always had. A half-configured
// static fallback remains an error.
func NewHostManagerFromEnv(getenv func(string) string) (*Manager, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	vetoed, err := parseLocalCacheVeto(getenv(hostEnabledEnv))
	if err != nil {
		return nil, err
	}
	explicitlyOn, err := parseExplicitEnabled(getenv(hostEnabledEnv))
	if err != nil {
		return nil, err
	}
	if explicitlyOn {
		hasEndpoints := strings.TrimSpace(getenv(hostEndpointsEnv)) != ""
		hasToken := strings.TrimSpace(getenv(hostTokenFileEnv)) != ""
		if hasEndpoints != hasToken {
			return nil, fmt.Errorf("%s and %s must be set together for static fallback", hostEndpointsEnv, hostTokenFileEnv)
		}
		if hasEndpoints {
			static, err := NewHostClientFromEnv(getenv)
			if err != nil {
				return nil, err
			}
			// Legacy static mode is explicit, deliberate operator
			// configuration; it never combines with a local veto (there is
			// nothing dynamic in it to veto), and NewStaticManager already
			// refuses signed discovery outright regardless.
			return NewStaticManager(static), nil
		}
		if strings.TrimSpace(getenv(hostTokenValueEnv)) != "" {
			return nil, fmt.Errorf("%s is forbidden; use signed discovery or %s", hostTokenValueEnv, hostTokenFileEnv)
		}
	}
	manager := NewManager(nil)
	if vetoed {
		manager.VetoDynamic()
	}
	return manager, nil
}

// parseLocalCacheVeto extends parseExplicitEnabled's boolean parsing to
// distinguish "never configured" from "explicitly turned off". Those used to
// mean the same thing, because enablement was a boot-time env gate; now only
// an explicit 0/false is meaningful, and it means something different: a
// standing local veto over whatever the control plane later grants, not
// "the feature doesn't exist on this host".
func parseLocalCacheVeto(raw string) (vetoed bool, err error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "1", "true":
		return false, nil
	case "0", "false":
		return true, nil
	default:
		return false, fmt.Errorf("%s must be one of 1, true, 0, or false", hostEnabledEnv)
	}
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

// DynamicWireEndpoint is the heartbeat wire shape for one region cache node:
// URL, relative weight, and the SPKI pin set the control plane recorded when
// the node registered (a set, not a single pin, so a rotation can ship
// old+new together and not race this host's 5s topology cache). Kept
// distinct from Endpoint because pins arrive as hex on the wire and must be
// decoded to fixed-size binary before anything downstream can compare them
// at constant time.
type DynamicWireEndpoint struct {
	URL    string
	Weight float64
	Pins   []string
}

// ParseDynamicEndpoints converts heartbeat-reported endpoints into validated
// Endpoint values, in the same spirit as parseWeightedEndpoints above: parse
// once, reject with a specific per-entry reason, never carry a half-valid
// entry forward hoping something downstream catches it.
//
// Every endpoint over the network must carry at least one well-formed SPKI
// pin. A missing, empty, or malformed pin REJECTS that endpoint here, at
// parse time — it never becomes "no pin", which would silently fall back to
// default certificate verification. That fallback is the exact failure this
// design exists to close off, so there is deliberately no code path in here
// that can produce an Endpoint with an https URL and zero Pins.
//
// The one exception is plain HTTP, and only because
// validateHostEndpointTransport (called first, below) already restricts
// http:// to loopback: there is no TLS handshake on that path to pin
// against. That restriction is what keeps this from being abusable — a
// compromised control plane cannot dodge pinning on a real network endpoint
// by relabeling its scheme, because loopback-only for http:// was already
// enforced before pinning existed.
func ParseDynamicEndpoints(raw []DynamicWireEndpoint) ([]Endpoint, error) {
	endpoints := make([]Endpoint, 0, len(raw))
	for i, entry := range raw {
		if err := validateHostEndpointTransport(entry.URL); err != nil {
			return nil, fmt.Errorf("endpoint %d: %w", i+1, err)
		}
		plainHTTP := strings.HasPrefix(strings.TrimSpace(entry.URL), "http://")
		pins, err := parseDynamicPins(entry.Pins, plainHTTP)
		if err != nil {
			return nil, fmt.Errorf("endpoint %d: %w", i+1, err)
		}
		weight := entry.Weight
		if weight <= 0 || math.IsNaN(weight) || math.IsInf(weight, 0) {
			weight = 1
		}
		endpoints = append(endpoints, Endpoint{URL: entry.URL, Weight: weight, Pins: pins})
	}
	return endpoints, nil
}

func parseDynamicPins(raw []string, plainHTTP bool) ([]SPKIPin, error) {
	if len(raw) == 0 {
		if plainHTTP {
			return nil, nil
		}
		return nil, fmt.Errorf("spki pin is required for a network cache endpoint")
	}
	pins := make([]SPKIPin, 0, len(raw))
	seen := make(map[SPKIPin]struct{}, len(raw))
	for j, p := range raw {
		pin, err := ParseSPKIPin(p)
		if err != nil {
			return nil, fmt.Errorf("pin %d: %w", j+1, err)
		}
		if _, dup := seen[pin]; dup {
			return nil, fmt.Errorf("pin %d: duplicate pin", j+1)
		}
		seen[pin] = struct{}{}
		pins = append(pins, pin)
	}
	return pins, nil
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
	// Below cache-agent's IdleTimeout (60 s): over HTTP/1.1 a host keeps many
	// idle connections per node, and one the node has just closed must not be
	// the one a GET picks up.
	transport.IdleConnTimeout = 50 * time.Second
	http1Only(transport)
	return &http.Client{Transport: transport, CheckRedirect: rejectRedirect}, nil
}

// http1Only keeps a cache transport on HTTP/1.1, so the connection limits above
// mean what they say. Over TLS Go negotiates HTTP/2 by default, and HTTP/2 puts
// every request to one host on ONE connection: a restore's 64 parallel 1 MiB
// chunk GETs then share a single TCP/TLS stream per cache node. Prod EU,
// 2026-11-03: one connection per host per node, each GET 100-200 ms (past the
// 200 ms request timeout in the tail, which falls back to S3), ~256 MB/s per
// node and ~513 MB/s per restore on every host, so a 4 GiB memory image plus
// 7 GB of rootfs took 21.7 s. The same 64 x 1 MiB GETs over TLS in one
// process: HTTP/2 288-302 MB/s, per-GET p50 192-200 ms; HTTP/1.1 959-1272 MB/s,
// p50 35-48 ms.
//
// An empty TLSNextProto turns HTTP/2 off for good: the transport then never
// offers h2 in ALPN, so a cache node that speaks it still answers HTTP/1.1.
func http1Only(t *http.Transport) {
	t.ForceAttemptHTTP2 = false
	t.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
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
