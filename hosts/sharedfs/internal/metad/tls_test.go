package metad

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
)

type tlsID struct {
	srv  *tls.Config
	cert *x509.Certificate
}

func newTLSID(t *testing.T) tlsID {
	t.Helper()
	dir := t.TempDir()
	if _, err := sfstls.MakeCert(dir, time.Now()); err != nil {
		t.Fatal(err)
	}
	srv, cert, err := sfstls.LoadServer(dir)
	if err != nil {
		t.Fatal(err)
	}
	return tlsID{srv, cert}
}

func pinnedHTTP(certs ...*x509.Certificate) *http.Client {
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: sfstls.PinConfig(certs...)}}
}

// A pair on -tls require, each peer pinned to the other: a client's chunk
// PUT is acked with both copies, the replica copy crossed to the peer as
// TLS (counted on the peer's chunk port, no plaintext there), and the peer
// serves the chunk. Pinned to a third certificate, the peer copy is never
// made (nothing acked as peer-durable).
func TestTLSPeerCopies(t *testing.T) {
	for _, wrongPin := range []bool{false, true} {
		name := "pinned"
		if wrongPin {
			name = "peer not pinned"
		}
		t.Run(name, func(t *testing.T) {
			kv, prefix := testKV(t)
			ids := [2]tlsID{newTLSID(t), newTLSID(t)}
			var ols, hls [2]net.Listener
			for i := range 2 {
				ols[i], _ = net.Listen("tcp", "127.0.0.1:0")
				hls[i], _ = net.Listen("tcp", "127.0.0.1:0")
			}
			var s [2]*Server
			for i := range 2 {
				cfg := DefaultConfig()
				cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
				cfg.Peer, cfg.Durability = "https://"+hls[1-i].Addr().String(), "peer"
				cfg.TLSMode, cfg.TLS, cfg.TLSCert = sfstls.Require, ids[i].srv, ids[i].cert
				cfg.PeerTLS = sfstls.FixedPins(ids[1-i].cert)
				if wrongPin && i == 0 {
					cfg.PeerTLS = sfstls.FixedPins(newTLSID(t).cert)
				}
				var err error
				if s[i], err = New(cfg, kv); err != nil {
					t.Fatal(err)
				}
				s[i].Serve(s[i].WrapTLS(ols[i], hls[i]))
				t.Cleanup(s[i].Close)
			}
			raw := randChunk(256 << 10)
			sha := shaHex(raw)
			req, _ := http.NewRequest(http.MethodPut, "https://"+hls[0].Addr().String()+"/chunk/"+sha, bytes.NewReader(dedupe.Encode(raw)))
			req.Header.Set("X-Sfs-Codec", "1")
			resp, err := pinnedHTTP(ids[0].cert).Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if wrongPin {
				if resp.StatusCode == 200 && resp.Header.Get("X-Sfs-Durability") == "peer" {
					t.Fatal("acked as on both nodes although the peer's certificate is not pinned")
				}
				if n := s[1].tlsHTTP.Plain.Load(); n != 0 {
					t.Fatalf("the peer served %d plaintext connections", n)
				}
				t.Logf("unpinned peer: PUT answered %d %q", resp.StatusCode, strings.TrimSpace(string(body)))
				return
			}
			if resp.StatusCode != 200 || resp.Header.Get("X-Sfs-Durability") != "peer" {
				t.Fatalf("PUT: %d %q durability %q", resp.StatusCode, body, resp.Header.Get("X-Sfs-Durability"))
			}
			if s[1].tlsHTTP.TLS.Load() < 1 || s[1].tlsHTTP.Plain.Load()+s[1].tlsHTTP.PlainRefused.Load() != 0 {
				t.Fatalf("peer's chunk port: %v", s[1].tlsHTTP.Out())
			}
			g, err := pinnedHTTP(ids[1].cert).Get("https://" + hls[1].Addr().String() + "/chunk/" + sha)
			if err != nil {
				t.Fatal(err)
			}
			got, _ := io.ReadAll(g.Body)
			g.Body.Close()
			if g.StatusCode != 200 {
				t.Fatalf("GET from the peer: %d", g.StatusCode)
			}
			if dec, err := dedupe.Decode(got); err == nil {
				got = dec
			}
			if !bytes.Equal(got, raw) {
				t.Fatalf("the peer's copy differs (%d bytes)", len(got))
			}
			st := s[0].Stats()["tls"].(map[string]any)
			if st["mode"] != "require" || st["peer_tls"] != true || st["cert_sha256"] != sfstls.Fingerprint(ids[0].cert) {
				t.Fatalf("/stats tls %v", st)
			}
		})
	}
}

// The peer leg is never in clear by mistake: an https:// peer needs pins,
// and require refuses an http:// peer.
func TestTLSPeerConfigRefused(t *testing.T) {
	id := newTLSID(t)
	for _, c := range []struct {
		name string
		set  func(*Config)
		want string
	}{
		{"https peer without pins", func(c *Config) { c.Peer = "https://127.0.0.1:1" }, "needs -tls-pins"},
		{"require with an http peer", func(c *Config) {
			c.Peer, c.TLSMode, c.TLS, c.TLSCert = "http://127.0.0.1:1", sfstls.Require, id.srv, id.cert
		}, "in clear"},
		{"prefer without a certificate", func(c *Config) { c.TLSMode = sfstls.Prefer }, "server certificate"},
	} {
		cfg := DefaultConfig()
		cfg.Prefix, cfg.Chunks = "sfstest", t.TempDir()
		c.set(&cfg)
		if _, err := New(cfg, NewMemKV()); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s: %v, want %q", c.name, err, c.want)
		}
	}
}
