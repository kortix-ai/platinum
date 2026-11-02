package s3

import (
	"strings"
	"testing"
)

// install.sh copies the control plane's PT_S3_ENDPOINT into host.env verbatim.
// The CP's own client and the cell gateway accept a URL there; this client used
// to reject one ("Endpoint url cannot have fully qualified paths"), and the host
// ran with S3 silently disabled. Found on the bench lane on 2026-10-14.
func TestNewAcceptsTheEndpointFormsTheControlPlaneAccepts(t *testing.T) {
	base := Config{Bucket: "b", AccessKey: "ak", SecretKey: "sk", Region: "fr-par"}
	for _, tc := range []struct {
		endpoint string
		useSSL   bool
		host     string
		scheme   string
	}{
		{"s3.nl-ams.scw.cloud", true, "s3.nl-ams.scw.cloud", "https"},           // prod's bare form, unchanged
		{"https://s3.fr-par.scw.cloud", true, "s3.fr-par.scw.cloud", "https"},   // the form that used to fail
		{"https://s3.fr-par.scw.cloud/", false, "s3.fr-par.scw.cloud", "https"}, // an explicit scheme decides TLS
		{"http://127.0.0.1:9000", true, "127.0.0.1:9000", "http"},
		{"localhost:9000", false, "localhost:9000", "http"},
	} {
		cfg := base
		cfg.Endpoint, cfg.UseSSL = tc.endpoint, tc.useSSL
		c, err := New(cfg)
		if err != nil {
			t.Fatalf("New(%q): %v", tc.endpoint, err)
		}
		u := c.mc.EndpointURL()
		if u.Host != tc.host || u.Scheme != tc.scheme {
			t.Fatalf("New(%q) dials %s://%s, want %s://%s", tc.endpoint, u.Scheme, u.Host, tc.scheme, tc.host)
		}
	}
}

func TestNewRefusesAnEndpointWithAPathAndSaysWhy(t *testing.T) {
	_, err := New(Config{Endpoint: "https://s3.fr-par.scw.cloud/platinum-bench-cas", Bucket: "b", AccessKey: "ak", SecretKey: "sk"})
	if err == nil || !strings.Contains(err.Error(), "has a path") {
		t.Fatalf("want a clear path error, got %v", err)
	}
}
