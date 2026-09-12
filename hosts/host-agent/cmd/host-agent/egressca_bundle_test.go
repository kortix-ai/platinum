package main

// An image with no CA bundle must still boot.
//
// prepareGuestTrust hard-failed when none of the three candidate bundle paths
// existed, and on 2026-08-09 that killed sandbox.create for a tenant whose
// template was built FROM ubuntu:22.04:
//
//   [failed_start] prepare create-time guest trust:
//   no supported CA bundle in guest image
//
// Verified against the official image — all three candidates are MISSING,
// because ubuntu:22.04 ships no ca-certificates package:
//
//   /etc/ssl/certs/ca-certificates.crt   MISSING
//   /etc/pki/tls/certs/ca-bundle.crt     MISSING
//   /etc/ssl/cert.pem                    MISSING
//
// Refusing was backwards. We only run this path when the sandbox has egress
// transforms, which means all of its TLS terminates on our proxy and is
// re-signed by the CA we just injected. The image had no public roots to
// preserve, so a bundle of our CA alone loses nothing and is the difference
// between the guest's HTTPS working and the sandbox not booting at all.

import (
	"bytes"
	"os"
	"strings"
	"testing"
)

var pemCert = []byte("-----BEGIN CERTIFICATE-----\nOURCA\n-----END CERTIFICATE-----\n")

func TestBundleFromAnImageWithNoTrustStore(t *testing.T) {
	// THE UBUNTU 22.04 CASE. Empty base must produce a usable bundle, not an
	// error and not an empty file.
	got := combineCABundle(nil, pemCert)
	if !bytes.Contains(got, pemCert) {
		t.Fatalf("our CA is missing from the bundle:\n%s", got)
	}
	if !bytes.Contains(got, []byte(caMarker)) {
		t.Fatalf("marker missing — the append would not be reversible:\n%s", got)
	}
	// Nothing may precede the marker when there was no base.
	if !bytes.HasPrefix(got, []byte(caMarker)) {
		t.Fatalf("unexpected leading bytes before the marker:\n%q", got)
	}
}

func TestBundleKeepsTheImagesOwnRootsFirst(t *testing.T) {
	// The pre-existing behaviour must be byte-identical: distro roots first,
	// ours appended behind the marker. A sandbox whose image HAS a trust store
	// must keep reaching the public internet directly where the proxy splices.
	base := []byte("-----BEGIN CERTIFICATE-----\nDISTROROOT\n-----END CERTIFICATE-----\n")
	got := combineCABundle(base, pemCert)
	if !bytes.HasPrefix(got, base) {
		t.Fatalf("image roots are no longer first:\n%s", got)
	}
	if bytes.Index(got, []byte("DISTROROOT")) > bytes.Index(got, []byte("OURCA")) {
		t.Fatal("our CA was placed before the image's own roots")
	}
}

func TestBundleSeparatesBlocksWhenTheBaseLacksATrailingNewline(t *testing.T) {
	// A missing newline splices two PEM blocks into one unparseable record, and
	// OpenSSL stops reading the bundle there — silently dropping every root
	// after it. Load-bearing, and invisible unless asserted.
	base := []byte("-----BEGIN CERTIFICATE-----\nDISTROROOT\n-----END CERTIFICATE-----")
	got := combineCABundle(base, pemCert)
	if !bytes.Contains(got, []byte("-----END CERTIFICATE-----\n"+caMarker)) {
		t.Fatalf("no newline inserted between the base and the marker:\n%q", got)
	}
}

func TestBundleDoesNotDoubleUpTheNewline(t *testing.T) {
	base := []byte("-----BEGIN CERTIFICATE-----\nDISTROROOT\n-----END CERTIFICATE-----\n")
	got := combineCABundle(base, pemCert)
	if bytes.Contains(got, []byte("\n\n"+caMarker)) {
		t.Fatalf("blank line inserted before the marker:\n%q", got)
	}
}

func TestBundleIsGreppableForRemoval(t *testing.T) {
	// Removing a transform strips from the marker on. If the marker is not on
	// its own line, that strip either misses or eats a real certificate.
	got := string(combineCABundle(
		[]byte("-----BEGIN CERTIFICATE-----\nDISTROROOT\n-----END CERTIFICATE-----\n"), pemCert))
	var found bool
	for _, line := range strings.Split(got, "\n") {
		if line == caMarker {
			found = true
		}
	}
	if !found {
		t.Fatalf("marker is not on a line of its own:\n%q", got)
	}
}

func TestSourceGuardNoBundleIsNoLongerFatal(t *testing.T) {
	// The behavioural tests above call combineCABundle directly, so they would
	// all pass even if prepareGuestTrust still returned early on a missing
	// bundle. Assert the error return is gone from the source.
	raw, err := os.ReadFile("egressca.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	if strings.Contains(src, `return nil, fmt.Errorf("no supported CA bundle in guest image")`) {
		t.Fatal("a missing CA bundle is fatal again — ubuntu:22.04 templates cannot boot")
	}
	if !strings.Contains(src, "combineCABundle(base, ca.pemCert)") {
		t.Fatal("prepareGuestTrust no longer builds its bundle through combineCABundle")
	}
}
