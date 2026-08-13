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
	if err := os.WriteFile(openPath, []byte("secret"), 0o644); err != nil {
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
