package metad

import (
	"errors"
	"fmt"
	"log"
	"net"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Transport encryption of metad's ports (package sfstls has the trust
// model). Config.TLSMode:
//
//   - off: plaintext on every port, the listeners unwrapped (as before).
//   - prefer: each port takes TLS and plaintext; a plaintext connection is
//     served, counted (/stats tls.<port>.plain, plain_live) and logged once
//     a minute per source.
//   - require: a plaintext connection is refused: answered with a one-line
//     reason in its protocol's error form, then closed; counted
//     (plain_refused) and logged.
//
// The peer leg: -peer https://... is TLS verified against -tls-pins.
// require refuses to start with an http:// peer, which would carry this
// metad's chunk copies in clear.

// refuseOpsMsg and refuseHTTPMsg: what a refused plaintext client is told.
const refuseMsg = "metad requires TLS (-tls require): start this client with -tls-pins"

func refuseOps(c net.Conn) {
	wire.WriteFrame(c, wire2.FError, wire.ErrorMsg{Error: refuseMsg})
}

func refuseHTTP(c net.Conn) {
	fmt.Fprintf(c, "HTTP/1.1 426 Upgrade Required\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: %d\r\n\r\n%s\n", len(refuseMsg)+1, refuseMsg)
}

// checkPeerTLS: an https:// peer needs pins; require needs an https:// peer.
func checkPeerTLS(cfg Config) error {
	https := strings.HasPrefix(cfg.Peer, "https://")
	if https && cfg.PeerTLS == nil {
		return errors.New("-peer https:// needs -tls-pins (a pins file with the peer metad's certificate)")
	}
	if cfg.Peer != "" && !https && cfg.TLSMode == sfstls.Require {
		return fmt.Errorf("-tls require with -peer %s: this metad would send its chunk copies to its peer in clear (use -peer https://... with -tls-pins)", cfg.Peer)
	}
	if cfg.TLSMode != sfstls.Off && cfg.TLS == nil {
		return errors.New("-tls " + cfg.TLSMode.String() + " needs a server certificate (-tls-dir)")
	}
	return nil
}

// WrapTLS wraps the ops and chunk listeners per Config.TLSMode (Run does;
// a caller of Serve with its own listeners passes them through it).
func (s *Server) WrapTLS(opsLn, httpLn net.Listener) (net.Listener, net.Listener) {
	if s.cfg.Peer != "" && !strings.HasPrefix(s.cfg.Peer, "https://") && s.cfg.TLSMode != sfstls.Off {
		log.Printf("metad tls: WARNING -peer %s is http://: chunk copies to the peer go in clear", s.cfg.Peer)
	}
	o := sfstls.Listen(opsLn, sfstls.Options{Mode: s.cfg.TLSMode, Config: s.cfg.TLS, Name: "ops", Stats: &s.tlsOps, Refuse: refuseOps})
	h := sfstls.Listen(httpLn, sfstls.Options{Mode: s.cfg.TLSMode, Config: s.cfg.TLS, Name: "http", Stats: &s.tlsHTTP, Refuse: refuseHTTP})
	return o, h
}

// FilesListen wraps the file API's listener as Run wraps metad's ports.
func FilesListen(ln net.Listener, cfg Config) net.Listener {
	st := cfg.TLSFiles
	if st == nil {
		st = &sfstls.Stats{}
	}
	return sfstls.Listen(ln, sfstls.Options{Mode: cfg.TLSMode, Config: cfg.TLS, Name: "files", Stats: st, Refuse: refuseHTTP})
}

func (s *Server) tlsDesc() string {
	if s.cfg.TLSMode == sfstls.Off || s.cfg.TLSCert == nil {
		return s.cfg.TLSMode.String()
	}
	return fmt.Sprintf("%s(cert %.16s, until %s)", s.cfg.TLSMode, sfstls.Fingerprint(s.cfg.TLSCert), s.cfg.TLSCert.NotAfter.UTC().Format(time.DateOnly))
}

// tlsOut is /stats → tls: the mode, this metad's pin and its expiry (alert
// well before it), and each port's counters. plain_live 0 on every port of
// every metad is the condition for require.
func (s *Server) tlsOut() map[string]any {
	out := map[string]any{"mode": s.cfg.TLSMode.String(), "peer_tls": strings.HasPrefix(s.cfg.Peer, "https://")}
	if c := s.cfg.TLSCert; c != nil {
		out["cert_sha256"] = sfstls.Fingerprint(c)
		out["not_after"] = c.NotAfter.Unix()
	}
	if s.cfg.TLSMode != sfstls.Off {
		out["ops"], out["http"] = s.tlsOps.Out(), s.tlsHTTP.Out()
		if s.cfg.TLSFiles != nil {
			out["files"] = s.cfg.TLSFiles.Out()
		}
	}
	return out
}
