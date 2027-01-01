package regionalcache

import (
	"context"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNewHostClientFromEnvDisabledIgnoresOtherSettings(t *testing.T) {
	c, err := NewHostClientFromEnv(mapEnv(map[string]string{
		hostEnabledEnv:   "0",
		hostEndpointsEnv: "://broken",
		hostTokenFileEnv: "/does/not/exist",
	}))
	if err != nil || c != nil {
		t.Fatalf("disabled client = %#v, %v; want nil, nil", c, err)
	}
}

func TestNewHostClientFromEnvWeightedEndpointsAndTokenFile(t *testing.T) {
	tokenPath := writePrivateFile(t, "token", "test-token\n")
	c, err := NewHostClientFromEnv(mapEnv(map[string]string{
		hostEnabledEnv:      "true",
		hostLegacyStaticEnv: "true",
		hostEndpointsEnv:    "https://cache-a.internal:8082|2.5,https://cache-b.internal:8082",
		hostTokenFileEnv:    tokenPath,
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if len(c.endpoints) != 2 || c.endpoints[0].weight != 2.5 || c.endpoints[1].weight != 1 {
		t.Fatalf("endpoints = %#v", c.endpoints)
	}
	if c.token != "test-token" {
		t.Fatal("client did not load the file token")
	}
}

func TestNewHostClientFromEnvRequiresExplicitLegacyStaticMode(t *testing.T) {
	tokenPath := writePrivateFile(t, "token", "test-token\n")
	_, err := NewHostClientFromEnv(mapEnv(map[string]string{
		hostEnabledEnv:   "true",
		hostEndpointsEnv: "https://cache.internal:8082",
		hostTokenFileEnv: tokenPath,
	}))
	if err == nil || !strings.Contains(err.Error(), hostLegacyStaticEnv) {
		t.Fatalf("implicit legacy static credentials error = %v", err)
	}
}

func TestNewHostClientFromEnvHTTPRequiresLoopback(t *testing.T) {
	tokenPath := writePrivateFile(t, "token", "test-token")
	tests := []struct {
		name     string
		endpoint string
		wantErr  bool
	}{
		{name: "private IPv4", endpoint: "http://10.0.0.1:8082", wantErr: true},
		{name: "loopback IPv4", endpoint: "http://127.0.0.1:8082"},
		{name: "loopback IPv6", endpoint: "http://[::1]:8082"},
		{name: "CGNAT overlay IPv4", endpoint: "http://100.64.0.2:8082", wantErr: true},
		{name: "private IPv6", endpoint: "http://[fd00::1]:8082", wantErr: true},
		{name: "public IPv4", endpoint: "http://203.0.113.1:8082", wantErr: true},
		{name: "DNS cannot prove private", endpoint: "http://cache.internal:8082", wantErr: true},
		{name: "HTTPS DNS", endpoint: "https://cache.internal:8082"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, err := NewHostClientFromEnv(mapEnv(map[string]string{
				hostEnabledEnv:      "1",
				hostLegacyStaticEnv: "1",
				hostEndpointsEnv:    tt.endpoint,
				hostTokenFileEnv:    tokenPath,
			}))
			if c != nil {
				defer c.Close()
			}
			if tt.wantErr && err == nil {
				t.Fatal("expected error")
			}
			if !tt.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
		})
	}
}

func TestReadHostSecretFileRejectsMultipleLinesAndNUL(t *testing.T) {
	for _, tt := range []struct {
		name  string
		value string
	}{
		{name: "LF separated", value: "token\nsecond"},
		{name: "CRLF separated", value: "token\r\nsecond"},
		{name: "extra trailing line", value: "token\n\n"},
		{name: "NUL", value: "token\x00second"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			path := writePrivateFile(t, "token", tt.value)
			if _, err := readHostSecretFile(path); err == nil {
				t.Fatal("expected error")
			}
		})
	}

	for _, value := range []string{"token", "token\n", "token\r\n"} {
		path := writePrivateFile(t, "token", value)
		got, err := readHostSecretFile(path)
		if err != nil {
			t.Fatalf("readHostSecretFile(%q): %v", value, err)
		}
		if got != "token" {
			t.Fatalf("readHostSecretFile(%q) = %q", value, got)
		}
	}
}

func TestNewHostClientFromEnvRejectsTokenValuesAndUnsafeFiles(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
	}{
		{name: "token value", env: map[string]string{hostTokenValueEnv: "do-not-use-env"}},
		{name: "missing token path", env: map[string]string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tt.env[hostEnabledEnv] = "1"
			tt.env[hostLegacyStaticEnv] = "1"
			tt.env[hostEndpointsEnv] = "https://cache.internal"
			if _, err := NewHostClientFromEnv(mapEnv(tt.env)); err == nil {
				t.Fatal("expected error")
			}
		})
	}

	openPath := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(openPath, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Chmod, not WriteFile's mode: a 077 umask would make the file private.
	if err := os.Chmod(openPath, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := NewHostClientFromEnv(mapEnv(map[string]string{
		hostEnabledEnv: "1", hostLegacyStaticEnv: "1", hostEndpointsEnv: "https://cache.internal", hostTokenFileEnv: openPath,
	}))
	if err == nil || !strings.Contains(err.Error(), "permissions") {
		t.Fatalf("unsafe token error = %v", err)
	}
}

func TestNewHostClientFromEnvRejectsInvalidEnableWeightAndPartialMTLS(t *testing.T) {
	tokenPath := writePrivateFile(t, "token", "test-token")
	for _, env := range []map[string]string{
		{hostEnabledEnv: "yes"},
		{hostEnabledEnv: "1", hostLegacyStaticEnv: "1", hostEndpointsEnv: "https://cache.internal|0", hostTokenFileEnv: tokenPath},
		{hostEnabledEnv: "1", hostLegacyStaticEnv: "1", hostEndpointsEnv: "https://cache.internal", hostTokenFileEnv: tokenPath, hostClientCertFileEnv: tokenPath},
	} {
		if _, err := NewHostClientFromEnv(mapEnv(env)); err == nil {
			t.Fatalf("expected error for %#v", env)
		}
	}
}

func TestNewHostClientFromEnvCustomCA(t *testing.T) {
	var gotAuth string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		http.NotFound(w, r)
	}))
	defer srv.Close()

	caPath := filepath.Join(t.TempDir(), "ca.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
	if err := os.WriteFile(caPath, certPEM, 0o644); err != nil {
		t.Fatal(err)
	}
	clientCertPath := filepath.Join(t.TempDir(), "client-cert.pem")
	if err := os.WriteFile(clientCertPath, certPEM, 0o644); err != nil {
		t.Fatal(err)
	}
	clientKeyPath := filepath.Join(t.TempDir(), "client-key.pem")
	keyDER, err := x509.MarshalPKCS8PrivateKey(srv.TLS.Certificates[0].PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(clientKeyPath, keyPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	tokenPath := writePrivateFile(t, "token", "test-token")
	c, err := NewHostClientFromEnv(mapEnv(map[string]string{
		hostEnabledEnv:        "1",
		hostLegacyStaticEnv:   "1",
		hostEndpointsEnv:      srv.URL,
		hostTokenFileEnv:      tokenPath,
		hostCAFileEnv:         caPath,
		hostClientCertFileEnv: clientCertPath,
		hostClientKeyFileEnv:  clientKeyPath,
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, err = c.Get(context.Background(), strings.Repeat("a", 64))
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Get error = %v, want miss", err)
	}
	if gotAuth != "Bearer test-token" {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	transport, ok := c.http.Transport.(*http.Transport)
	if !ok || transport.TLSClientConfig == nil || transport.TLSClientConfig.RootCAs == nil {
		t.Fatal("custom CA was not installed on the regional-cache transport")
	}
	if got := len(transport.TLSClientConfig.RootCAs.Subjects()); got != 1 {
		t.Fatalf("custom CA pool has %d subjects, want exactly the pinned certificate", got)
	}
	if transport.MaxIdleConns != 256 || transport.MaxIdleConnsPerHost != 128 || transport.MaxConnsPerHost != 128 {
		t.Fatalf("cache transport pool is not burst-bounded: idle=%d per_host=%d max_per_host=%d",
			transport.MaxIdleConns, transport.MaxIdleConnsPerHost, transport.MaxConnsPerHost)
	}
	if c.http.CheckRedirect == nil {
		t.Fatal("regional-cache client must reject redirects")
	}
	if err := c.http.CheckRedirect(&http.Request{}, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("redirect error = %v, want http.ErrUseLastResponse", err)
	}
}

func TestParseDynamicEndpointsRequiresPinForNetworkEndpoint(t *testing.T) {
	validPin := strings.Repeat("ab", 32)
	otherPin := strings.Repeat("cd", 32)
	tests := []struct {
		name    string
		entry   DynamicWireEndpoint
		wantErr string
	}{
		{
			name:    "https with no pin at all",
			entry:   DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1},
			wantErr: "spki pin is required",
		},
		{
			name:    "https with an explicitly empty pin list",
			entry:   DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{}},
			wantErr: "spki pin is required",
		},
		{
			name:    "https with a malformed pin",
			entry:   DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{"not-hex"}},
			wantErr: "pin 1",
		},
		{
			name:    "https with a wrong-length pin",
			entry:   DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{validPin[:32]}},
			wantErr: "pin 1",
		},
		{
			name:    "https with a duplicate pin in the set",
			entry:   DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{validPin, validPin}},
			wantErr: "duplicate pin",
		},
		{
			name:  "https with one valid pin",
			entry: DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{validPin}},
		},
		{
			name:  "https with a rotation pin set",
			entry: DynamicWireEndpoint{URL: "https://cache.internal:8082", Weight: 1, Pins: []string{validPin, otherPin}},
		},
		{
			name:  "loopback http needs no pin",
			entry: DynamicWireEndpoint{URL: "http://127.0.0.1:8082", Weight: 1},
		},
		{
			name:    "non-loopback http is rejected regardless of pin",
			entry:   DynamicWireEndpoint{URL: "http://10.0.0.1:8082", Weight: 1, Pins: []string{validPin}},
			wantErr: "loopback",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			endpoints, err := ParseDynamicEndpoints([]DynamicWireEndpoint{tt.entry})
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("err = %v, want containing %q", err, tt.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if len(endpoints) != 1 || endpoints[0].URL != tt.entry.URL {
				t.Fatalf("endpoints = %#v", endpoints)
			}
			if len(endpoints[0].Pins) != len(tt.entry.Pins) {
				t.Fatalf("pins = %d, want %d", len(endpoints[0].Pins), len(tt.entry.Pins))
			}
		})
	}
}

func TestParseDynamicEndpointsDefaultsNonPositiveWeight(t *testing.T) {
	endpoints, err := ParseDynamicEndpoints([]DynamicWireEndpoint{
		{URL: "http://127.0.0.1:8082", Weight: 0},
		{URL: "http://127.0.0.1:8083", Weight: -5},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, ep := range endpoints {
		if ep.Weight != 1 {
			t.Fatalf("endpoint %q weight = %g, want 1", ep.URL, ep.Weight)
		}
	}
}

// TestNewHostManagerFromEnvNeverReturnsNil is the load-bearing assertion for
// the whole "L2 enablement is a control-plane decision" change: a Manager
// must exist regardless of PT_REGIONAL_CACHE_ENABLED, so that a heartbeat
// carrying hosts.regional_cache_enabled=true can actually turn L2 on without
// an SSH session to flip a boot-time env var first.
func TestNewHostManagerFromEnvNeverReturnsNil(t *testing.T) {
	for _, raw := range []string{"", "0", "false", "1", "true"} {
		t.Run("enabled="+raw, func(t *testing.T) {
			m, err := NewHostManagerFromEnv(mapEnv(map[string]string{hostEnabledEnv: raw}))
			if err != nil {
				t.Fatal(err)
			}
			if m == nil {
				t.Fatal("Manager is nil")
			}
			t.Cleanup(m.Close)
			if _, err := m.Get(context.Background(), strings.Repeat("a", 64)); !errors.Is(err, ErrDisabled) {
				t.Fatalf("Get on a never-granted Manager = %v, want ErrDisabled", err)
			}
		})
	}
}

// TestNewHostManagerFromEnvExplicitFalseVetoesControlPlaneGrant proves the
// local-kill-switch half of the contract: PT_REGIONAL_CACHE_ENABLED=0 must
// make every future Update() (i.e. every future heartbeat grant) a no-op,
// regardless of how valid or well-signed that grant looks.
func TestNewHostManagerFromEnvExplicitFalseVetoesControlPlaneGrant(t *testing.T) {
	m, err := NewHostManagerFromEnv(mapEnv(map[string]string{hostEnabledEnv: "0"}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("should never be reachable"))
	}))
	defer srv.Close()
	if err := m.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: srv.URL}}, Grant: "grant",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	}); err != nil {
		t.Fatalf("vetoed Update should return nil, not error: %v", err)
	}
	if _, err := m.Get(context.Background(), strings.Repeat("a", 64)); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Get after a vetoed Update = %v, want ErrDisabled (grant must not have been adopted)", err)
	}
}

func mapEnv(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

func writePrivateFile(t *testing.T, name, value string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(value), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}
