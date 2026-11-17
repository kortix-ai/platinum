package main

// The image's CA bundle is the guest's to write.
//
// prepareCAInOverlay copies /etc/ssl/certs/ca-certificates.crt (or the next
// candidate) out of the guest's rootfs on every cold boot of a sandbox with
// egress transforms. It dumped the file with no size limit onto the host data
// disk and then os.ReadFile'd all of it: root in the guest makes that file
// huge, or a sparse giant, then stops and starts, and the host disk fills or
// the agent runs out of memory, on every start retry. These tests run
// prepareCAInOverlay against a fake debugfs (guestFSRunHook) whose image says
// what the tests need it to.

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeCAImage is an ext4 image as debugfs sees it: stat, dump and the
// replace script replaceFileInExt4 writes.
type fakeCAImage struct {
	files    map[string][]byte // guest path -> what dump writes
	sizes    map[string]int64  // guest path -> what stat reports, when not len(files[p])
	dumped   []string
	timeouts map[string]time.Duration // "stat <p>" / "dump <p>" -> the run's Timeout
}

func (f *fakeCAImage) run(tool guestFSTool) ([]byte, error) {
	a := tool.Argv
	switch {
	case len(a) == 4 && a[0] == "debugfs" && a[1] == "-R" && strings.HasPrefix(a[2], "stat "):
		p := strings.TrimPrefix(a[2], "stat ")
		f.timeouts[a[2]] = tool.Timeout
		size, ok := f.sizes[p]
		if !ok {
			b, exists := f.files[p]
			if !exists {
				return []byte(p + ": File not found by ext2_lookup\n"), nil // debugfs -R exits 0
			}
			size = int64(len(b))
		}
		return fmt.Appendf(nil, "Inode: 12   Type: regular    Mode:  0644   Flags: 0x80000\n"+
			"User:     0   Group:     0   Project:     0   Size: %d\n", size), nil
	case len(a) == 4 && a[0] == "debugfs" && a[1] == "-R" && strings.HasPrefix(a[2], "dump "):
		fs := strings.Fields(a[2]) // dump <guest path> <host stage>
		f.dumped = append(f.dumped, fs[1])
		f.timeouts["dump "+fs[1]] = tool.Timeout
		b, ok := f.files[fs[1]]
		if !ok {
			return []byte(fs[1] + ": File not found by ext2_lookup\n"), nil
		}
		return nil, os.WriteFile(fs[2], b, 0o644)
	case len(a) == 5 && a[0] == "debugfs" && a[1] == "-w" && a[2] == "-f":
		for _, line := range strings.Split(string(tool.Stdin), "\n") { // debugfsReplaceScript
			if fs := strings.Fields(line); len(fs) == 3 && fs[0] == "write" {
				b, err := os.ReadFile(fs[1])
				if err != nil {
					return nil, err
				}
				f.files[fs[2]] = b
				delete(f.sizes, fs[2])
			}
		}
		return nil, nil
	}
	return nil, fmt.Errorf("unexpected guestfs tool %q", a)
}

// prepareWithImage runs prepareCAInOverlay over img and returns the combined
// bundle it wrote into the image, and our CA's PEM.
func prepareWithImage(t *testing.T, img *fakeCAImage) (bundle, pemCert []byte) {
	t.Helper()
	const id = "sbx_ca_overlay"
	prevRoot, prevHook := dataRoot, guestFSRunHook
	dataRoot = t.TempDir()
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o700); err != nil {
		t.Fatal(err)
	}
	img.timeouts = map[string]time.Duration{}
	guestFSRunHook = img.run
	t.Cleanup(func() {
		forgetSandboxCA(id)
		dataRoot, guestFSRunHook = prevRoot, prevHook
	})
	ca, err := loadOrCreateSandboxCA(id, jail)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepareCAInOverlay(filepath.Join(jail, "rootfs.ext4"), jail, ca); err != nil {
		t.Fatalf("a bundle the host will not copy must not fail the boot: %v", err)
	}
	got, ok := img.files[guestCABundlePath]
	if !ok {
		t.Fatal("no combined bundle was written into the image")
	}
	return got, ca.pemCert
}

func caBundleOf(n int) []byte {
	cert := []byte("-----BEGIN CERTIFICATE-----\nDISTROROOT\n-----END CERTIFICATE-----\n")
	return bytes.Repeat(cert, n/len(cert)+1)[:n:n]
}

const (
	debianBundle = "/etc/ssl/certs/ca-certificates.crt"
	rhelBundle   = "/etc/pki/tls/certs/ca-bundle.crt"
)

func TestOversizedGuestCABundleIsNeverCopied(t *testing.T) {
	// A sparse terabyte: stat says so. The dump would write what the guest
	// wrote; here only guestCABundleMax+1 bytes, so the old code's copy and
	// read of it stay cheap enough to observe.
	img := &fakeCAImage{
		files: map[string][]byte{debianBundle: caBundleOf(guestCABundleMax + 1)},
		sizes: map[string]int64{debianBundle: 1 << 40},
	}
	bundle, pemCert := prepareWithImage(t, img)
	for _, p := range img.dumped {
		if p == debianBundle {
			t.Fatalf("a %d-byte bundle was dumped onto the host disk; the size must be checked first", int64(1<<40))
		}
	}
	// Exactly what an image with no bundle gets: our CA alone.
	if want := combineCABundle(nil, pemCert); !bytes.Equal(bundle, want) {
		t.Fatalf("an oversized bundle must degrade like a missing one: got %d bytes, want %d", len(bundle), len(want))
	}
}

func TestOversizedGuestCABundleFallsThroughLikeAMissingOne(t *testing.T) {
	rhel := caBundleOf(200 << 10)
	img := &fakeCAImage{
		files: map[string][]byte{debianBundle: caBundleOf(guestCABundleMax + 1), rhelBundle: rhel},
	}
	bundle, pemCert := prepareWithImage(t, img)
	if want := combineCABundle(rhel, pemCert); !bytes.Equal(bundle, want) {
		t.Fatalf("the next candidate must be used, as when the first is absent: got %d bytes, want %d", len(bundle), len(want))
	}
}

// The read is capped too: a dump that comes out larger than stat said is
// refused, never read whole.
func TestGuestCABundleLargerThanItsInodeIsRefused(t *testing.T) {
	img := &fakeCAImage{
		files: map[string][]byte{debianBundle: caBundleOf(guestCABundleMax + 1)},
		sizes: map[string]int64{debianBundle: 1000},
	}
	bundle, pemCert := prepareWithImage(t, img)
	if want := combineCABundle(nil, pemCert); !bytes.Equal(bundle, want) {
		t.Fatalf("a dump over the cap must be refused: got %d bytes, want %d", len(bundle), len(want))
	}
}

// A real bundle is unchanged, and no debugfs run over the guest's bundle can
// hold the start forever.
func TestOrdinaryGuestCABundleIsKeptAndEveryRunIsBounded(t *testing.T) {
	debian := caBundleOf(250 << 10)
	img := &fakeCAImage{files: map[string][]byte{debianBundle: debian}}
	bundle, pemCert := prepareWithImage(t, img)
	if want := combineCABundle(debian, pemCert); !bytes.Equal(bundle, want) {
		t.Fatalf("the image's roots must come first, as before: got %d bytes, want %d", len(bundle), len(want))
	}
	for _, run := range []string{"stat " + debianBundle, "dump " + debianBundle, "stat " + guestCABundlePath} {
		if d, ran := img.timeouts[run]; !ran || d <= 0 {
			t.Fatalf("debugfs %s: ran=%v timeout=%v, want a timeout", run, ran, d)
		}
	}
}

func TestNoGuestCABundleStillBoots(t *testing.T) {
	bundle, pemCert := prepareWithImage(t, &fakeCAImage{files: map[string][]byte{}})
	if want := combineCABundle(nil, pemCert); !bytes.Equal(bundle, want) {
		t.Fatalf("got %d bytes, want %d", len(bundle), len(want))
	}
}
