// ptvol-audit-secrets lists volume commits whose image holds a boot env file
// or an egress CA file that a host wrote into a volume root before run_env
// (host-agent bootenv.go): /etc/pt-env, which carries the sandbox's
// create-time env (credentials, typically), and the per-sandbox CA files.
// Every commit and fork of such a volume carries them.
//
// It reads a LOCAL copy of the volume store only, laid out as the bucket's
// P/vol/ prefix (for example `aws s3 sync s3://<bucket>/P/vol/ ./vol
// --exclude '*/blocks/*'`): <org>/<volume>/commits/<commit>/index.bin and the
// index pages under <org>/idx/. It opens no network connection, writes
// nothing, and never reads a file's bytes: an index row says a path exists
// and how big it is, which is all a finding needs. It prints no value.
//
// Output: one JSON object per finding on stdout. Exit status 0 when nothing
// was found, 1 when something was, 2 on an error.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// auditPaths are the index paths a host-agent wrote into a root before
// run_env, and what each one is.
var auditPaths = []struct{ path, kind string }{
	{"etc/pt-env", "env"},
	{"etc/pt-egress-ca.crt", "ca"},
	{"etc/pt-egress-ca-bundle.crt", "ca"},
	// The live install (host-agent egressca.go guestCAInstallScript) also
	// copied the authority into the distro trust stores and a login profile.
	{"usr/local/share/ca-certificates/pt-egress.crt", "ca"},
	{"etc/pki/ca-trust/source/anchors/pt-egress.crt", "ca"},
	{"etc/profile.d/pt-egress-ca.sh", "ca"},
}

// finding is one output line.
type finding struct {
	Org    string `json:"org"`
	Volume string `json:"volume"`
	Commit string `json:"commit"`
	Path   string `json:"path"`
	Kind   string `json:"kind"`
	Size   uint64 `json:"size"`
}

// scanError is a commit that could not be read.
type scanError struct {
	Org    string `json:"org"`
	Volume string `json:"volume"`
	Commit string `json:"commit"`
	Error  string `json:"error"`
}

func main() {
	root := flag.String("root", "", "local copy of the volume store's P/vol/ prefix")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "usage: ptvol-audit-secrets -root DIR\n\nLists volume commits holding /etc/pt-env or an egress CA file. Reads local files only.")
		flag.PrintDefaults()
	}
	flag.Parse()
	if *root == "" || flag.NArg() > 0 {
		flag.Usage()
		os.Exit(2)
	}
	found, errs, err := audit(context.Background(), *root, os.Stdout, os.Stderr)
	switch {
	case err != nil:
		fmt.Fprintln(os.Stderr, "ptvol-audit-secrets:", err)
		os.Exit(2)
	case errs > 0:
		os.Exit(2)
	case found > 0:
		os.Exit(1)
	}
}

// audit scans every commit under root, writing findings to out and unreadable
// commits to errOut, and returns their counts.
func audit(ctx context.Context, root string, out, errOut io.Writer) (found, errs int, err error) {
	commits, err := findCommits(root)
	if err != nil {
		return 0, 0, err
	}
	st := &dirStore{root: root}
	enc, errEnc := json.NewEncoder(out), json.NewEncoder(errOut)
	for _, c := range commits {
		hits, cerr := scanCommit(ctx, st, c)
		if cerr != nil {
			errs++
			_ = errEnc.Encode(scanError{Org: c.org, Volume: c.volume, Commit: c.commit, Error: cerr.Error()})
			continue
		}
		for _, f := range hits {
			found++
			if err := enc.Encode(f); err != nil {
				return found, errs, err
			}
		}
	}
	return found, errs, nil
}

type commitDir struct{ org, volume, commit string }

func (c commitDir) dir() string { return volimg.CommitDir(c.org, c.volume, c.commit) }

// findCommits finds <org>/<volume>/commits/<commit>/index.bin under root,
// sorted.
func findCommits(root string) ([]commitDir, error) {
	var out []commitDir
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() || d.Name() != "index.bin" {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		parts := strings.Split(filepath.ToSlash(rel), "/")
		if len(parts) == 5 && parts[2] == "commits" {
			out = append(out, commitDir{org: parts[0], volume: parts[1], commit: parts[3]})
		}
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].dir() < out[j].dir() })
	return out, err
}

func scanCommit(ctx context.Context, st volimg.BlockStore, c commitDir) ([]finding, error) {
	x, err := volimg.LoadIndexAt(ctx, st, c.org, c.dir(), "")
	if err != nil {
		return nil, err
	}
	var out []finding
	for _, a := range auditPaths {
		e, ok, err := x.Lookup(ctx, a.path)
		if err != nil {
			return nil, fmt.Errorf("lookup %s: %w", a.path, err)
		}
		if ok && e.Type == volimg.TypeFile {
			out = append(out, finding{Org: c.org, Volume: c.volume, Commit: c.commit, Path: "/" + a.path, Kind: a.kind, Size: e.Size})
		}
	}
	return out, nil
}

// errReadOnly: the audit never writes.
var errReadOnly = errors.New("ptvol-audit-secrets: read-only store")

// dirStore is a read-only volimg.BlockStore over a local copy of P/vol/.
type dirStore struct{ root string }

func (d *dirStore) read(key string) ([]byte, error) {
	b, err := os.ReadFile(filepath.Join(d.root, filepath.FromSlash(key)))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, volimg.ErrNotFound
	}
	return b, err
}

// object reads a content-addressed object where the S3 store would look:
// the org, its trash, then the platform org. It must hash to sha.
func (d *dirStore) object(kind volimg.Kind, org, sha string) ([]byte, error) {
	want, err := volimg.ParseSHA(sha)
	if err != nil {
		return nil, err
	}
	keys := []string{volimg.ObjectKey(org, kind, sha)}
	if org != volimg.PlatformOrg {
		keys = append(keys, volimg.TrashKey(org, kind, sha), volimg.ObjectKey(volimg.PlatformOrg, kind, sha))
	}
	for _, k := range keys {
		blob, err := d.read(k)
		if errors.Is(err, volimg.ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if raw, derr := volimg.Decode(blob); derr == nil && volimg.Sum(raw) == want {
			return raw, nil
		}
		if volimg.Sum(blob) == want { // stored bare
			return blob, nil
		}
		return nil, fmt.Errorf("%s failed verification", k)
	}
	return nil, volimg.ErrNotFound
}

func (d *dirStore) Get(_ context.Context, org, sha string) ([]byte, error) {
	return d.object(volimg.KindBlocks, org, sha)
}

func (d *dirStore) Has(_ context.Context, org, sha string) (bool, error) {
	_, err := d.object(volimg.KindBlocks, org, sha)
	if errors.Is(err, volimg.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

func (d *dirStore) GetMeta(_ context.Context, kind volimg.Kind, org, sha string) ([]byte, error) {
	return d.object(kind, org, sha)
}

func (d *dirStore) GetFile(_ context.Context, key string) ([]byte, error) { return d.read(key) }

func (d *dirStore) Put(context.Context, string, []byte) (string, bool, error) {
	return "", false, errReadOnly
}
func (d *dirStore) PutMeta(context.Context, volimg.Kind, string, []byte) (string, bool, error) {
	return "", false, errReadOnly
}
func (d *dirStore) Claim(context.Context, string, string) error   { return errReadOnly }
func (d *dirStore) PutFile(context.Context, string, []byte) error { return errReadOnly }
