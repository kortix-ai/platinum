package main

import (
	"flag"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// chunkAddrsOf: the chunk HTTP address of each metad in a comma list (same
// host, wire2.HTTPPort), in the same order, so the chunk store fails over
// with the ops connection.
func chunkAddrsOf(metad string) string {
	var out []string
	for _, a := range wire.Addrs(metad) {
		host, _, err := net.SplitHostPort(a)
		if err != nil {
			host = a // no port given
		}
		out = append(out, net.JoinHostPort(host, strconv.Itoa(wire2.HTTPPort)))
	}
	return strings.Join(out, ",")
}

func init() {
	register("mount", runMount)
}

// sharedfs mount -metad host:7600 -http host:7601 -vol NAME -cache DIR [-id ID] MOUNTPOINT
func runMount(args []string) error {
	fs := flag.NewFlagSet("mount", flag.ExitOnError)
	var c client2.Config
	fs.StringVar(&c.Metad, "metad", "127.0.0.1:7600", "metad ops addr")
	fs.StringVar(&c.HTTP, "http", "", "metad chunk HTTP addr (default: metad host:7601)")
	fs.StringVar(&c.Vol, "vol", "", "volume name")
	fs.StringVar(&c.Org, "org", "", "the volume's org: its chunks go to that org's store (\"\" = the base store)")
	fs.StringVar(&c.Cache, "cache", "", "cache dir (default /var/sfs/c2/<vol>-<mountname>)")
	fs.StringVar(&c.ID, "id", "", "client id (default <host>/<mountname>)")
	fs.DurationVar(&c.EntryTimeout, "entry-timeout", time.Second, "kernel entry cache timeout")
	fs.DurationVar(&c.AttrTimeout, "attr-timeout", time.Second, "kernel attr cache timeout")
	fs.DurationVar(&c.NegTimeout, "neg-timeout", 0, "kernel negative entry timeout in shared dirs (0 = none: see client2.Config)")
	fs.StringVar(&c.CTO, "cto", "stream", "close-to-open freshness: stream|strict")
	fs.BoolVar(&c.AsyncClose, "async-close", false, "close returns before publish commits (bench only)")
	fs.BoolVar(&c.Notify, "notify", false, "watch replay: raise IN_ATTRIB on this mount for remote changes")
	fs.StringVar(&c.Debug, "debug", "", "debug HTTP addr serving /stats")
	fs.StringVar(&c.Record, "record", "", "record the chunks reads first touch; saved to /.sfs-rec/NAME at unmount (or POST /record/save on -debug)")
	fs.StringVar(&c.Replay, "replay", "", "at mount start, prefetch the chunks recorded in /.sfs-rec/NAME")
	fs.BoolVar(&c.FuseDebug, "fuse-debug", false, "log every FUSE op")
	fs.BoolVar(&c.Verbose, "v", false, "verbose")
	fs.BoolVar(&c.NoLeases, "no-leases", false, "disable P3 delegations (pure shared mode)")
	fs.Int64Var(&c.CacheBytes, "cache-mb", 0, "metadata cache budget in MiB across inodes, dentries and listings (0 = unbounded)")
	fs.StringVar(&c.Exp, "x", "", "fastfuse experiments: comma list (client2/exps.go), \"all\" = the default set, -name removes one")
	fs.IntVar(&c.MaxWrite, "max-write", 0, "FUSE max_write bytes (default 1 MiB)")
	fs.IntVar(&c.MaxBackground, "max-background", 0, "FUSE max_background (default 64)")
	fs.DurationVar(&c.SpinRead, "spin", 0, "FUSE reader spins this long on a non-blocking read before blocking (0 = block)")
	credFile := fs.String("cred", "", "file holding the control plane's credential for the volume (re-read when it changes; the nonce metad accepted is written to <cache>/cred.applied)")
	tlsPins := fs.String("tls-pins", "", "pins file (PEM, the metads' certificates; reread when it changes): every connection to metad is TLS verified against it, never plaintext")
	fs.Parse(args)
	c.CacheBytes <<= 20
	if fs.NArg() != 1 || c.Vol == "" {
		return fmt.Errorf("usage: sharedfs mount -metad host:7600 -vol NAME [-cache DIR] MOUNTPOINT")
	}
	c.Mountpoint = fs.Arg(0)
	if c.HTTP == "" {
		c.HTTP = chunkAddrsOf(c.Metad)
	}
	if c.CTO != "stream" && c.CTO != "strict" {
		return fmt.Errorf("-cto must be stream or strict")
	}
	if c.Cache == "" {
		c.Cache = fmt.Sprintf("/var/platinum/sharedfs/cache/%s-%s", c.Vol, baseName(c.Mountpoint))
	}
	if *tlsPins != "" {
		pins, err := sfstls.OpenPins(*tlsPins)
		if err != nil {
			return err
		}
		c.TLS = pins
	}
	if *credFile != "" {
		c.Cred = client2.CredFile(*credFile)
		applied := filepath.Join(c.Cache, "cred.applied")
		c.OnCred = func(nonce string) {
			tmp := applied + ".tmp"
			if os.WriteFile(tmp, []byte(nonce+"\n"), 0o600) == nil {
				os.Rename(tmp, applied)
			}
		}
	}
	return client2.Mount(c)
}

func baseName(p string) string {
	for len(p) > 1 && p[len(p)-1] == '/' {
		p = p[:len(p)-1]
	}
	for i := len(p) - 1; i >= 0; i-- {
		if p[i] == '/' {
			return p[i+1:]
		}
	}
	return p
}
