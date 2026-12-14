package main

import (
	"crypto/x509"
	"encoding/pem"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
)

func init() {
	register("tls-cert", runTLSCert)
}

// envOr: the environment variable, or def when it is unset or empty.
func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

// runTLSCert makes this metad's TLS identity (package sfstls): a P-256 key
// (0600, never leaves the box) and a self-signed certificate for
// sfstls.ServerName in -dir, and prints the certificate, the entry to add to
// the lane's pins file. It refuses to replace an identity that exists:
// clients pin the certificate, so a new key is a new pin to distribute
// first. With -show it prints the existing certificate and its pin.
func runTLSCert(args []string) error {
	fs := flag.NewFlagSet("tls-cert", flag.ExitOnError)
	dir := fs.String("dir", envOr("SFS_TLS_DIR", "/etc/platinum/sharedfs-tls"), "where the key and certificate go")
	show := fs.Bool("show", false, "print the existing certificate instead of making one")
	fs.Parse(args)
	var certPEM []byte
	var err error
	if *show {
		certPEM, err = os.ReadFile(*dir + "/" + sfstls.CertFile)
	} else {
		certPEM, err = sfstls.MakeCert(*dir, time.Now())
	}
	if err != nil {
		return err
	}
	blk, _ := pem.Decode(certPEM)
	if blk == nil {
		return fmt.Errorf("%s/%s holds no certificate", *dir, sfstls.CertFile)
	}
	c, err := x509.ParseCertificate(blk.Bytes)
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "sharedfs metad certificate %q, sha256 %s, valid until %s; add it to every pins file (hosts' PT_SHAREDFS_TLS_PINS, the control plane's, the metads' -tls-pins) before this metad runs -tls\n",
		c.Subject.CommonName, sfstls.Fingerprint(c), c.NotAfter.UTC().Format(time.RFC3339))
	os.Stdout.Write(certPEM)
	return nil
}
