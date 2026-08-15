package buildsafe

import (
	"context"
	"net"
	"strings"
	"testing"
)

func publicResolver(_ context.Context, host string) ([]net.IPAddr, error) {
	return []net.IPAddr{{IP: net.ParseIP("140.82.114.4")}}, nil
}

func TestValidateGitURLAllowsKnownHTTPSOrigin(t *testing.T) {
	target, err := ValidateGitURL(context.Background(), "https://github.com/kortix-ai/platinum.git", nil, publicResolver)
	if err != nil {
		t.Fatal(err)
	}
	if target.URL.String() != "https://github.com/kortix-ai/platinum.git" || target.PinnedIP != "140.82.114.4" {
		t.Fatalf("unexpected target: %#v", target)
	}
}

func TestValidateGitURLRejectsUnsafeOrigins(t *testing.T) {
	for _, raw := range []string{
		"http://github.com/org/repo",
		"https://user:pass@github.com/org/repo",
		"https://github.com:8443/org/repo",
		"file:///etc/passwd",
		"ssh://github.com/org/repo",
		"https://evil.example/org/repo",
		"https://github.com/org/repo#fragment",
		"https://github.com/org/repo?redirect=internal",
	} {
		t.Run(strings.ReplaceAll(raw, "/", "_"), func(t *testing.T) {
			if _, err := ValidateGitURL(context.Background(), raw, nil, publicResolver); err == nil {
				t.Fatalf("expected %q to be rejected", raw)
			}
		})
	}
}

func TestValidateGitURLRejectsEverySpecialUseNetwork(t *testing.T) {
	for _, raw := range []string{
		"10.0.0.1", "100.64.0.1", "192.0.2.1", "198.18.0.1",
		"198.51.100.1", "203.0.113.1", "fc00::1", "2001:db8::1",
	} {
		t.Run(raw, func(t *testing.T) {
			resolver := func(_ context.Context, _ string) ([]net.IPAddr, error) {
				return []net.IPAddr{{IP: net.ParseIP(raw)}}, nil
			}
			if _, err := ValidateGitURL(context.Background(), "https://github.com/org/repo", nil, resolver); err == nil {
				t.Fatalf("expected special-use address %s to be rejected", raw)
			}
		})
	}
}

func TestValidateGitURLRejectsPrivateDNSAnswers(t *testing.T) {
	privateResolver := func(_ context.Context, _ string) ([]net.IPAddr, error) {
		return []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}, {IP: net.ParseIP("169.254.169.254")}}, nil
	}
	if _, err := ValidateGitURL(context.Background(), "https://github.com/org/repo", nil, privateResolver); err == nil {
		t.Fatal("expected private address rejection")
	}
}

func TestValidateGitURLCustomAllowlistStillRequiresPublicDNS(t *testing.T) {
	target, err := ValidateGitURL(context.Background(), "https://git.example.com/org/repo", []string{"git.example.com"}, publicResolver)
	if err != nil || target.Host != "git.example.com" {
		t.Fatalf("unexpected result: %#v, %v", target, err)
	}
}
