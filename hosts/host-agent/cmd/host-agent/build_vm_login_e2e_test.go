//go:build linux

package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const loginRegistryIP = "198.51.100.9"

// loginRegistry is a registry with one image, in a network of its own, as a build VM
// reaches nothing nearer. It gives the image only to who has the login, and notes every
// request that brings it. What asks at port 5444 is sent to a token address without TLS.
func loginRegistry(t *testing.T, dir, user, password string) (heard func() string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "login-e2e"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.ParseIP(loginRegistryIP)}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	for name, b := range map[string][]byte{"cert": ca, "key": pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), "login": []byte(base64.StdEncoding.EncodeToString([]byte(user + ":" + password)))} {
		if err := os.WriteFile(filepath.Join(dir, name), b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	const image = "mirror.gcr.io/library/alpine:3.20"
	down := func() { _ = exec.Command("sh", "-c", "ip netns del bvm-reg; ip link del bvm-r").Run() }
	down()
	t.Cleanup(down)
	if out, err := exec.Command("sh", "-c", `set -e
		podman pull -q `+image+`; podman save -q --format docker-dir -o "$1/image" `+image+`
		ip netns add bvm-reg; ip link add bvm-r type veth peer name eth0 netns bvm-reg; ip link set bvm-r up
		ip addr add 198.51.100.8/31 dev bvm-r; ip -n bvm-reg addr add `+loginRegistryIP+`/31 dev eth0
		ip -n bvm-reg link set eth0 up; ip -n bvm-reg route add default via 198.51.100.8`, "sh", dir).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	srv := exec.Command("ip", "netns", "exec", "bvm-reg", os.Args[0], "-test.run=^TestLoginRegistry$")
	srv.Env = append(os.Environ(), "PT_LOGIN_REGISTRY="+dir)
	if err := srv.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Process.Kill(); _ = srv.Wait() })
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if c, err := net.DialTimeout("tcp", loginRegistryIP+":5443", time.Second); err == nil {
			c.Close()
			break
		} else if time.Now().After(end) {
			t.Fatal(err)
		}
	}
	// The builder image trusts public registries; this one's certificate goes in first.
	old := buildVMCmd
	t.Cleanup(func() { buildVMCmd = old })
	trust := "for p in 5443 5444; do d=/etc/containers/certs.d/" + loginRegistryIP + ":$p; mkdir -p $d; echo " + base64.StdEncoding.EncodeToString(ca) + " | base64 -d > $d/ca.crt; done; "
	buildVMCmd = []string{old[0], old[1], trust + old[2]}
	return func() string { b, _ := os.ReadFile(filepath.Join(dir, "heard")); return string(b) }
}

// TestLoginRegistry is the registry, a process of its own.
func TestLoginRegistry(t *testing.T) {
	dir := os.Getenv("PT_LOGIN_REGISTRY")
	if dir == "" {
		t.Skip("part of TestBuildVME2ELogin")
	}
	login, err := os.ReadFile(filepath.Join(dir, "login"))
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := os.ReadFile(filepath.Join(dir, "image", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var kind struct{ MediaType string }
	if err := json.Unmarshal(manifest, &kind); err != nil {
		t.Fatal(err)
	}
	heard, err := os.OpenFile(filepath.Join(dir, "heard"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	registry := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Basic "+string(login) {
			fmt.Fprintf(heard, "tls=%v %s\n", r.TLS != nil, r.URL.Path)
		}
		name := filepath.Base(r.URL.Path)
		switch {
		case r.URL.Path == "/token" && r.Header.Get("Authorization") == "Basic "+string(login):
			fmt.Fprint(w, `{"token":"t0ken"}`)
		case r.URL.Path == "/token" || r.Header.Get("Authorization") != "Bearer t0ken":
			realm := "https://" + loginRegistryIP + ":5443/token"
			if strings.HasSuffix(r.Host, ":5444") {
				realm = "http://" + loginRegistryIP + ":5080/token"
			}
			w.Header().Set("WWW-Authenticate", `Bearer realm="`+realm+`",service="r"`)
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}`)
		case strings.Contains(r.URL.Path, "/manifests/"):
			w.Header().Set("Content-Type", kind.MediaType)
			w.Header().Set("Docker-Content-Digest", fmt.Sprintf("sha256:%x", sha256.Sum256(manifest)))
			_, _ = w.Write(manifest)
		case strings.Contains(r.URL.Path, "/blobs/"):
			http.ServeFile(w, r, filepath.Join(dir, "image", strings.TrimPrefix(name, "sha256:")))
		}
	})
	go func() { _ = http.ListenAndServe(loginRegistryIP+":5080", registry) }()
	tls := func(port string) error {
		return http.ListenAndServeTLS(loginRegistryIP+port, filepath.Join(dir, "cert"), filepath.Join(dir, "key"), registry)
	}
	go func() { _ = tls(":5444") }()
	t.Fatal(tls(":5443"))
}

// An image its registry gives only to who signs in: the guest pulls it with the login
// of the command, which goes to nobody but the registry and is on no disk.
func TestBuildVME2ELogin(t *testing.T) {
	build, said := buildVMBuilds(t)
	word := make([]byte, 12)
	_, _ = rand.Read(word)
	user, password := "robot", "mark"+hex.EncodeToString(word)
	heard := loginRegistry(t, t.TempDir(), user, password)
	noDiskHolds(t, password, base64.StdEncoding.EncodeToString([]byte(user+":"+password)))
	old := askRegistryLogin
	t.Cleanup(func() { askRegistryLogin = old })
	const good, plain = loginRegistryIP + ":5443/acme/web", loginRegistryIP + ":5444/acme/web"
	for _, c := range []struct {
		name, repository, loginOf, password, want string
		gets                                      bool // the registry gets the login
	}{
		{"the login", good, "cmd_1", password, "", true},
		{"a wrong one", good, "cmd_1", "wr0ng", pullRefused + good + ":1", false},
		{"none", good, "", "", "unable to retrieve auth token", false},
		{"a token address without TLS", plain, "cmd_1", password, "no valid https", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			before := heard()
			askRegistryLogin = func(context.Context, string, string) (registryLogin, error) {
				return registryLogin{c.repository, user, c.password}, nil
			}
			rootfs, logs, err := build(context.Background(), buildVMRequest{Op: "template.build_from_image", Image: c.repository + ":1", LoginOf: c.loginOf, MaxSizeMb: 2048}, nil)
			switch {
			case c.want == "" && err != nil:
				t.Fatalf("%v\n%s", err, logs)
			case c.want == "":
				if _, err := os.Stat(rootfs); err != nil {
					t.Error(err)
				}
				_ = os.RemoveAll(filepath.Dir(rootfs))
			case err == nil || !strings.Contains(err.Error()+logs, c.want):
				t.Errorf("err = %v\n%s", err, logs)
			}
			now := strings.TrimPrefix(heard(), before)
			if (now != "") != c.gets || strings.Contains(now, "tls=false") || strings.Contains(strings.ReplaceAll(now, "tls=true /token\n", ""), "tls") {
				t.Errorf("the login came in %q", now)
			}
		})
	}
	if strings.Contains(said(), password) {
		t.Error("the log has the password")
	}
}
