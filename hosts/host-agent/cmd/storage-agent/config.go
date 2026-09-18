package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"unicode"
)

// Defaults. The data-plane port is deliberately NOT 18048: that is the
// vsock-RPC port every host already listens on for the control plane, and a
// second service on it would silently break sandbox scheduling.
const (
	defaultListenPort        = 18055
	defaultMetricsListen     = "127.0.0.1:19093"
	defaultRoot              = "/var/lib/platinum-storage/objects"
	defaultNodeKeyFile       = "/etc/platinum/storage-node-api-key"
	defaultUpstreamCredsFile = "/etc/platinum/storage-upstream-credentials"
	defaultLocalCredsFile    = "/etc/platinum/storage-local-credentials"
	defaultMinFreeBytes      = int64(8) << 30
	defaultMaxObjectBytes    = int64(64) << 20
	defaultHighWatermark     = 0.85
	defaultLowWatermark      = 0.75
	defaultRevalidateSeconds = 300
)

var agentVersion = "dev"

type credential struct {
	AccessKey string `json:"access_key"`
	SecretKey string `json:"secret_key"`
}

type config struct {
	listen        string
	metricsListen string
	root          string

	capacityBytes  int64
	minFreeBytes   int64
	maxObjectBytes int64
	highWatermark  float64
	lowWatermark   float64
	revalidateTTL  int64

	upstreamEndpoint string
	upstreamRegion   string
	upstream         credential
	local            credential

	controlPlaneURL string
	nodeID          string
	nodeKey         string

	guardMount string
}

// loadConfig reads every knob from the environment. Nothing that is a secret is
// ever read from argv: credentials arrive only through 0600 files whose paths
// the environment names, so `ps` and the unit file never carry a key.
func loadConfig() (*config, error) {
	c := &config{
		root:          envOr("PT_STORAGE_ROOT", defaultRoot),
		metricsListen: envOr("PT_STORAGE_METRICS_LISTEN", defaultMetricsListen),
		listen:        strings.TrimSpace(os.Getenv("PT_STORAGE_LISTEN")),
		guardMount:    strings.TrimSpace(os.Getenv("PT_STORAGE_GUARD_MOUNT")),
	}
	var err error
	if c.capacityBytes, err = requiredInt64("PT_STORAGE_CAPACITY_BYTES"); err != nil {
		return nil, err
	}
	if c.minFreeBytes, err = int64Env("PT_STORAGE_MIN_FREE_BYTES", defaultMinFreeBytes); err != nil {
		return nil, err
	}
	if c.maxObjectBytes, err = int64Env("PT_STORAGE_MAX_OBJECT_BYTES", defaultMaxObjectBytes); err != nil {
		return nil, err
	}
	if c.highWatermark, err = floatEnv("PT_STORAGE_HIGH_WATERMARK", defaultHighWatermark); err != nil {
		return nil, err
	}
	if c.lowWatermark, err = floatEnv("PT_STORAGE_LOW_WATERMARK", defaultLowWatermark); err != nil {
		return nil, err
	}
	if c.lowWatermark >= c.highWatermark {
		return nil, errors.New("PT_STORAGE_LOW_WATERMARK must be below PT_STORAGE_HIGH_WATERMARK")
	}
	if c.revalidateTTL, err = int64Env("PT_STORAGE_REVALIDATE_TTL_SECONDS", defaultRevalidateSeconds); err != nil {
		return nil, err
	}

	c.upstreamEndpoint = strings.TrimSpace(os.Getenv("PT_STORAGE_UPSTREAM_ENDPOINT"))
	c.upstreamRegion = strings.TrimSpace(os.Getenv("PT_STORAGE_UPSTREAM_REGION"))
	if c.upstreamEndpoint == "" || c.upstreamRegion == "" {
		return nil, errors.New("PT_STORAGE_UPSTREAM_ENDPOINT and PT_STORAGE_UPSTREAM_REGION are required")
	}
	if c.upstream, err = readCredentialFile(envOr("PT_STORAGE_UPSTREAM_CREDENTIAL_FILE", defaultUpstreamCredsFile)); err != nil {
		return nil, fmt.Errorf("upstream credential: %w", err)
	}
	if c.local, err = readCredentialFile(envOr("PT_STORAGE_LOCAL_CREDENTIAL_FILE", defaultLocalCredsFile)); err != nil {
		return nil, fmt.Errorf("local caller credential: %w", err)
	}
	// The whole point of the boundary: the identity a caller presents must not
	// BE the upstream identity, or a caller who can reach this node has the
	// provider credential by simply reading its own configuration.
	if c.local.AccessKey == c.upstream.AccessKey || c.local.SecretKey == c.upstream.SecretKey {
		return nil, errors.New("the local caller credential must differ from the upstream provider credential")
	}

	c.controlPlaneURL = strings.TrimSpace(os.Getenv("PT_STORAGE_CONTROL_PLANE_URL"))
	c.nodeID = strings.TrimSpace(os.Getenv("PT_STORAGE_NODE_ID"))
	keyFile := envOr("PT_STORAGE_CONTROL_PLANE_API_KEY_FILE", defaultNodeKeyFile)
	if c.controlPlaneURL == "" || c.nodeID == "" {
		return nil, errors.New("PT_STORAGE_CONTROL_PLANE_URL and PT_STORAGE_NODE_ID are required")
	}
	if !storageNodeIDPattern.MatchString(c.nodeID) {
		return nil, errors.New("PT_STORAGE_NODE_ID has invalid format")
	}
	if c.nodeKey, err = readTokenFile(keyFile); err != nil {
		return nil, fmt.Errorf("read storage control-plane API key: %w", err)
	}

	if c.listen == "" {
		return nil, errors.New("PT_STORAGE_LISTEN is required")
	}
	if refusal := listenAddressRefusal(c.listen, nil); refusal != "" {
		return nil, fmt.Errorf("PT_STORAGE_LISTEN %s: %s", c.listen, refusal)
	}
	if refusal := listenAddressRefusal(c.metricsListen, nil); refusal != "" {
		return nil, fmt.Errorf("PT_STORAGE_METRICS_LISTEN %s: %s", c.metricsListen, refusal)
	}
	if !isLoopbackListen(c.metricsListen) {
		return nil, errors.New("PT_STORAGE_METRICS_LISTEN must use a concrete loopback address")
	}
	return c, nil
}

// listenAddressRefusal names the reason this address must not be bound, or ""
// when it is safe. A storage node terminates an S3 endpoint holding a provider
// credential; the only networks it may be reachable from are the loopback and
// the tailnet. Binding the wildcard or a routable address publishes an
// authenticated proxy in front of the object store to the internet, so the
// process refuses to start rather than starting and hoping a firewall is right.
//
// resolver is injectable so the check can be driven deterministically; nil uses
// the host resolver.
func listenAddressRefusal(addr string, resolver func(string) ([]net.IP, error)) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "must be host:port"
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return "port must be a number"
	}
	if port == "18048" {
		return "port 18048 is the vsock-RPC port and must not be reused"
	}
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if host == "" {
		return "must name a concrete interface address, never the wildcard"
	}
	var ips []net.IP
	if ip := net.ParseIP(host); ip != nil {
		ips = []net.IP{ip}
	} else {
		if resolver == nil {
			resolver = net.LookupIP
		}
		ips, err = resolver(host)
		if err != nil {
			return fmt.Sprintf("cannot be resolved: %v", err)
		}
		if len(ips) == 0 {
			return "resolves to no address"
		}
	}
	for _, ip := range ips {
		if ip.IsUnspecified() {
			return "must name a concrete interface address, never the wildcard"
		}
		if !isPrivateListenIP(ip) {
			return fmt.Sprintf("%s is a public address; bind the tailnet or loopback interface only", ip)
		}
	}
	return ""
}

// isPrivateListenIP reports whether an address is one this node may publish on:
// the loopback, an RFC1918 network, the 100.64.0.0/10 carrier-grade NAT range
// Tailscale allocates from, a link-local address, or their IPv6 equivalents
// (unique-local fd00::/8 and Tailscale's 100::/64 ULA prefix fd7a:115c:a1e0::/48).
func isPrivateListenIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		switch {
		case v4[0] == 10:
			return true
		case v4[0] == 172 && v4[1]&0xf0 == 16:
			return true
		case v4[0] == 192 && v4[1] == 168:
			return true
		case v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127: // 100.64.0.0/10, the tailnet
			return true
		}
		return false
	}
	return len(ip) == net.IPv6len && ip[0]&0xfe == 0xfc // fc00::/7 unique-local
}

func isLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(strings.Trim(strings.ToLower(host), "[]"))
	return ip != nil && ip.IsLoopback()
}

// readCredentialFile reads an access-key/secret pair from a private file. The
// pair never appears in the environment itself, so a crash dump, a `systemctl
// show`, or a child process inheriting the environment cannot leak it.
func readCredentialFile(path string) (credential, error) {
	if strings.TrimSpace(path) == "" {
		return credential{}, errors.New("path is not configured")
	}
	if err := validateSecretFile(path, 8<<10, true); err != nil {
		return credential{}, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return credential{}, err
	}
	var creds credential
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		name, value, ok := strings.Cut(line, "=")
		if !ok {
			return credential{}, errors.New("every line must be NAME=value")
		}
		value = strings.Trim(strings.TrimSpace(value), `"`)
		switch strings.TrimSpace(name) {
		case "ACCESS_KEY":
			creds.AccessKey = value
		case "SECRET_KEY":
			creds.SecretKey = value
		default:
			return credential{}, fmt.Errorf("unexpected key %q", strings.TrimSpace(name))
		}
	}
	if creds.AccessKey == "" || creds.SecretKey == "" {
		return credential{}, errors.New("must define ACCESS_KEY and SECRET_KEY")
	}
	if strings.IndexFunc(creds.AccessKey, unicode.IsSpace) >= 0 || strings.IndexFunc(creds.SecretKey, unicode.IsSpace) >= 0 {
		return credential{}, errors.New("credential values must not contain whitespace")
	}
	return creds, nil
}

func readTokenFile(path string) (string, error) {
	if err := validateSecretFile(path, 4096, true); err != nil {
		return "", err
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	raw := strings.TrimRight(string(contents), "\r\n")
	if raw == "" {
		return "", errors.New("is empty")
	}
	if strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return "", errors.New("must contain one whitespace-free token")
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

func envOr(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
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
