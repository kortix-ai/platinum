package main

import (
	"context"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/fileapi"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
)

func init() {
	register("metad", runMetad)
	register("metad-wipe", runMetadWipe)
	register("metad-kvbytes", runMetadKV)
	register("metad-gc", runMetadGC)
	register("metad-reach", runMetadReach)
	register("metad-stamp", runMetadStamp)
	register("metad-kvcopy", runMetadKVCopy)
	register("metad-init", runMetadInit)
}

// runMetadInit marks a blank store as a new deployment's, once: metad
// refuses to start on a store that holds no volume and no marker (a wrong
// DSN or cluster file, a wiped store). A store that holds anything is
// refused here; metad marks one with volumes itself.
func runMetadInit(args []string) error {
	fs := flag.NewFlagSet("metad-init", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	fs.Parse(args)
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	id, err := metad.InitStore(kv, *prefix)
	if err != nil {
		return err
	}
	fmt.Printf("initialized a new store: prefix %q is store %s\n", *prefix, id)
	return nil
}

// runMetadReach prints the chunks (sha256 hex of raw bytes) the volumes'
// retained history names: the set a chunk collector must keep (metad.Reach).
// With several -vol (comma list) a chunk shared by them prints once; -all
// walks every volume of the store (metad.ReachAll, -vol naming any legacy
// name-keyed ones).
func runMetadReach(args []string) error {
	fs := flag.NewFlagSet("metad-reach", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	vols := fs.String("vol", "", "volume(s), comma separated")
	all := fs.Bool("all", false, "every volume of the store")
	count := fs.Bool("count", false, "print only the counts")
	verify := fs.Bool("verify", false, "with -all: check that every chunk named can be read from the bucket (recipe and packs, loose object, or KV blob); fails when one cannot")
	verifyRead := fs.Int("verify-read", 2000, "with -verify: also read this many chunks whole and check their hash")
	s3End := fs.String("s3-endpoint", "", "with -verify: metad's -s3-endpoint; creds from env S3_ACCESS_KEY/S3_SECRET_KEY")
	s3Region := fs.String("s3-region", "us-east-1", "with -verify: metad's -s3-region")
	s3Bucket := fs.String("s3-bucket", "", "with -verify: metad's -s3-bucket")
	s3Prefix := fs.String("s3-prefix", "", "with -verify: metad's -s3-prefix")
	volRoot := fs.String("vol-root", "", "with -verify: metad's -vol-root")
	fs.Parse(args)
	if *vols == "" && !*all {
		return fmt.Errorf("-vol or -all required")
	}
	if *verify && !*all {
		return fmt.Errorf("-verify needs -all")
	}
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	if *verify {
		var legacy []string
		if *vols != "" {
			legacy = strings.Split(*vols, ",")
		}
		s3, err := metad.NewS3(*s3End, *s3Region, *s3Bucket, *s3Prefix, os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY"))
		if err != nil {
			return err
		}
		st, err := metad.VerifyChunks(kv, *prefix, legacy, s3, *volRoot, *verifyRead)
		if err != nil {
			return err
		}
		for _, m := range st.FirstMissing {
			fmt.Fprintf(os.Stderr, "reach verify: unreadable: %s\n", m)
		}
		fmt.Fprintf(os.Stderr, "reach verify: inodes=%d chunks=%d blobs=%d read=%d missing=%d\n", st.Inodes, st.Chunks, st.Blobs, st.Read, st.Missing)
		if st.Missing > 0 {
			return fmt.Errorf("%d chunk(s) the metadata names cannot be read", st.Missing)
		}
		return nil
	}
	if *all {
		var legacy []string
		if *vols != "" {
			legacy = strings.Split(*vols, ",")
		}
		st, err := metad.ReachAll(kv, *prefix, legacy, func(sha string) {
			if !*count {
				fmt.Println(sha)
			}
		})
		if err != nil {
			return err
		}
		fmt.Fprintf(os.Stderr, "reach all: inodes=%d list_blocks=%d chunks=%d\n", st.Inodes, st.ListBlocks, st.Chunks)
		return nil
	}
	seen := map[string]bool{}
	for _, v := range strings.Split(*vols, ",") {
		st, err := metad.Reach(kv, *prefix, v, seen, func(sha string) {
			if !*count {
				fmt.Println(sha)
			}
		})
		if err != nil {
			return fmt.Errorf("%s: %w", v, err)
		}
		fmt.Fprintf(os.Stderr, "reach %s: inodes=%d list_blocks=%d new_chunks=%d\n", v, st.Inodes, st.ListBlocks, st.Chunks)
	}
	fmt.Fprintf(os.Stderr, "reach total: %d chunks\n", len(seen))
	return nil
}

// runMetadStamp converts a Postgres store from stamp mode xid to group
// (kv_pgstamp.go). Stop every metad of the store first; start them again
// without SFS_PG_STAMP (group is the default) after it reports applied.
func runMetadStamp(args []string) error {
	fs := flag.NewFlagSet("metad-stamp", flag.ExitOnError)
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN)")
	to := fs.String("to", "group", "target stamp mode (only group)")
	apply := fs.Bool("apply", false, "convert (default: report what would be done, change nothing)")
	fs.Parse(args)
	if *to != "group" {
		return fmt.Errorf("-to %q: only group is a target", *to)
	}
	if *cluster == "" {
		return fmt.Errorf("-cluster (or $SFS_PG_DSN) required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	m, err := metad.PgMigrateStamp(ctx, *cluster, *apply)
	if err != nil {
		return err
	}
	from := m.From
	if from == "" {
		from = "empty"
	}
	how := "inferred"
	if m.Recorded {
		how = "recorded"
	}
	switch {
	case m.From == "group":
		fmt.Printf("stamp mode: group (%s), %d rows: nothing to do\n", how, m.Rows)
	case m.From == "":
		fmt.Printf("stamp mode: empty store: nothing to do (the first metad records group)\n")
	case m.Applied:
		fmt.Printf("stamp mode: %s (%s) -> group: applied; %d rows unchanged, heads=%d, sfs_stamp_g=%d\n", from, how, m.Rows, m.Head, m.StampG)
	default:
		fmt.Printf("stamp mode: %s (%s) -> group: dry run; would set heads=%d, sfs_stamp_g=%d over %d rows (rerun with -apply)\n", from, how, m.Head, m.StampG, m.Rows)
	}
	return nil
}

// runMetadGC trims MVCC history older than -keep, except versions pinned by
// snapshots and forks. Run by hand; nothing schedules it.
func runMetadGC(args []string) error {
	fs := flag.NewFlagSet("metad-gc", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	vol := fs.String("vol", "", "volume")
	keep := fs.Duration("keep", 24*time.Hour, "keep history at least this long")
	before := fs.String("before", "", "explicit cutoff versionstamp (hex), overrides -keep")
	dry := fs.Bool("dry", false, "count only")
	trimLog := fs.Bool("log", true, "also delete the volume's log entries before the cutoff (subscribers resuming from before it resync)")
	fs.Parse(args)
	if *vol == "" {
		return fmt.Errorf("-vol required")
	}
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	var cut []byte
	if *before != "" {
		if cut, err = hex.DecodeString(*before); err != nil || len(cut) != 10 {
			return fmt.Errorf("bad -before")
		}
	} else if cut, err = metad.StampAtAge(kv, *keep); err != nil {
		return err
	}
	t0 := time.Now()
	st, err := metad.GC(kv, *prefix, *vol, cut, *dry)
	if err != nil {
		return err
	}
	if *trimLog && !*dry {
		n, err := metad.TrimLog(kv, *prefix, *vol, cut)
		if err != nil {
			return err
		}
		fmt.Printf("log: %d rows deleted\n", n)
		if n, err = metad.TrimOps(kv, *prefix, *vol, cut); err != nil {
			return err
		}
		fmt.Printf("ops: %d idempotency records deleted\n", n)
	}
	fmt.Printf("gc %s/%s cutoff=%x pins=%d scanned=%d deleted=%d collapsed=%d dry=%v in %v\n", *prefix, *vol, cut, st.Pins, st.Scanned, st.Deleted, st.Collapsed, *dry, time.Since(t0).Round(time.Millisecond))
	return nil
}

func runMetad(args []string) error {
	cfg := metad.DefaultConfig()
	fs := flag.NewFlagSet("metad", flag.ExitOnError)
	fs.StringVar(&cfg.Listen, "listen", cfg.Listen, "ops TCP addr")
	fs.StringVar(&cfg.HTTP, "http", cfg.HTTP, "chunk HTTP addr")
	fs.StringVar(&cfg.KV, "kv", cfg.KV, "metadata store: pg | fdb (needs -tags fdb build) | mem (volatile, tests)")
	fs.StringVar(&cfg.KVArg, "cluster", os.Getenv("SFS_PG_DSN"), "pg: DSN (default $SFS_PG_DSN); fdb: cluster file (default /etc/foundationdb/fdb.cluster)")
	fs.StringVar(&cfg.Prefix, "prefix", cfg.Prefix, "top-level key prefix")
	fs.StringVar(&cfg.Chunks, "chunks", cfg.Chunks, "chunk store dir")
	fs.BoolVar(&cfg.Fsync, "fsync", cfg.Fsync, "fsync chunk files before acking")
	fs.StringVar(&cfg.Peer, "peer", "", "peer metad base URL (http://host:7601) for chunk replication")
	fs.StringVar(&cfg.Allow, "allow", cfg.Allow, "comma CIDR list of allowed sources for both ports (\"any\" = no filter)")
	fs.Int64Var(&cfg.SubQueue, "subqueue", cfg.SubQueue, "per-subscriber lag cap (bytes) before FResync")
	fs.StringVar(&cfg.S3Endpoint, "s3-endpoint", "", "S3 endpoint URL (enables the S3 chunk tier); creds from env S3_ACCESS_KEY/S3_SECRET_KEY")
	fs.StringVar(&cfg.S3Region, "s3-region", "us-east-1", "S3 region")
	fs.StringVar(&cfg.S3Bucket, "s3-bucket", "", "S3 bucket")
	fs.StringVar(&cfg.S3Prefix, "s3-prefix", "", "key prefix inside the bucket")
	fs.StringVar(&cfg.Durability, "durability", "", "chunk PUT ack after: node | peer | s3")
	fs.IntVar(&cfg.InlineKeep, "inline-keep", 0, "files up to this size stay inline; larger ones up to 8 KiB become deduped chunks (0 = 64, -1 = old: all <= 8 KiB inline)")
	fs.StringVar(&cfg.VolRoot, "vol-root", "", "the block volumes' store root in the bucket (the control plane's PT_S3_PREFIX + \"/vol\"): a volume's chunks go to its org's store there, deduplicated and collected with the block volumes' (\"\" = under -s3-prefix)")
	fs.DurationVar(&cfg.GCKeep, "gc-keep", 24*time.Hour, "scheduled history GC: keep this much history (0 = no scheduled GC); snapshots and forks keep what they read")
	fs.DurationVar(&cfg.GCEvery, "gc-every", time.Hour, "scheduled history GC: one pass per this, across every metad of the store")
	cacheMax := fs.String("cache-max", "0", "local chunk cache size (e.g. 200G; 0 = unbounded)")
	filesAddr := fs.String("files", "", "serve the control plane's file API on this addr (\"\" = off); token from env SFS_FILES_TOKEN")
	filesCache := fs.String("files-cache", "", "data cache of the file API's writers (default: <chunks>/../files-cache)")
	tlsMode := fs.String("tls", envOr("SFS_TLS", "off"), "TLS on the ops, chunk and file API ports: off | prefer (TLS and plaintext) | require (TLS only) (default $SFS_TLS, else off)")
	tlsDir := fs.String("tls-dir", envOr("SFS_TLS_DIR", "/etc/platinum/sharedfs-tls"), "this metad's key and certificate ("+sfstls.KeyFile+", "+sfstls.CertFile+"; `pt-sharedfs tls-cert` makes them)")
	tlsPins := fs.String("tls-pins", os.Getenv("SFS_TLS_PINS"), "pins file (PEM, the lane's metad certificates) an https:// -peer is verified against")
	fs.Parse(args)
	cfg.S3Access, cfg.S3Secret = os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY")
	// the secret shared with the control plane keys the host credentials
	// (metad/access.go); "cred" in -allow makes them required
	cfg.AccessSecret = os.Getenv("SFS_FILES_TOKEN")
	var err error
	if cfg.CacheMax, err = parseSize(*cacheMax); err != nil {
		return err
	}
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("metad %s", version)
	if cfg.TLSMode, err = sfstls.ParseMode(*tlsMode); err != nil {
		return err
	}
	if cfg.TLSMode != sfstls.Off {
		if cfg.TLS, cfg.TLSCert, err = sfstls.LoadServer(*tlsDir); err != nil {
			return err
		}
		if *filesAddr != "" {
			cfg.TLSFiles = &sfstls.Stats{}
		}
	}
	if *tlsPins != "" {
		if cfg.PeerTLS, err = sfstls.OpenPins(*tlsPins); err != nil {
			return err
		}
	}
	setMemLimit()
	if *filesAddr != "" {
		if err := startFiles(cfg, *filesAddr, *filesCache); err != nil {
			return err
		}
	}
	return metad.Run(cfg)
}

// startFiles serves the file API (internal/fileapi) next to this metad. It
// reaches metad over loopback as any client would; the listener takes the
// same source allow list as metad's own ports, and every request needs the
// bearer token.
func startFiles(cfg metad.Config, addr, cache string) error {
	if cache == "" {
		cache = filepath.Join(filepath.Dir(filepath.Clean(cfg.Chunks)), "files-cache")
	}
	fc := fileapi.Config{
		Metad: loopbackOf(cfg.Listen), MetadHTTP: loopbackOf(cfg.HTTP),
		Token: cfg.AccessSecret, Cache: cache,
		Keys: access.NewKeyring(cfg.AccessSecret), RequireCred: metad.AllowRequiresCred(cfg.Allow),
	}
	if cfg.TLSCert != nil {
		// over loopback to this metad's own ports, pinned to its own
		// certificate: a metad that requires TLS serves its file API too
		fc.TLS = sfstls.FixedPins(cfg.TLSCert)
	}
	api, err := fileapi.New(fc)
	if err != nil {
		return err
	}
	allow, err := metad.ParseAllow(cfg.Allow)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	log.Printf("metad file API listening on %s", ln.Addr())
	go func() {
		log.Printf("metad file API stopped: %v", api.Serve(metad.FilesListen(metad.WrapAllow(ln, allow, "files"), cfg)))
	}()
	return nil
}

// loopbackOf: a listen addr as this host dials it (0.0.0.0 / :: / "" -> loopback).
func loopbackOf(listen string) string {
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return listen
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port)
}

func runMetadWipe(args []string) error {
	fs := flag.NewFlagSet("metad-wipe", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	vol := fs.String("vol", "", "volume to delete (all keys)")
	fs.Parse(args)
	if *vol == "" {
		return fmt.Errorf("-vol required")
	}
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	if err := metad.Wipe(kv, *prefix, *vol); err != nil {
		return err
	}
	fmt.Printf("wiped %s/%s\n", *prefix, *vol)
	return nil
}

func runMetadKV(args []string) error {
	fs := flag.NewFlagSet("metad-kvbytes", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	vol := fs.String("vol", "", "volume")
	fs.Parse(args)
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	m, err := metad.KVBytes(kv, *prefix, *vol)
	if err != nil {
		return err
	}
	var n, kb, vb int64
	for c, v := range m {
		fmt.Printf("%-8s keys %10d keyB %12d valB %12d\n", c, v[0], v[1], v[2])
		n, kb, vb = n+v[0], kb+v[1], vb+v[2]
	}
	fmt.Printf("TOTAL    keys %10d keyB %12d valB %12d bytes %d\n", n, kb, vb, kb+vb)
	if st, err := metad.VolStats(kv, *prefix, *vol); err == nil {
		fmt.Printf("VOLSTAT  bytes %d files %d\n", st["bytes"], st["files"])
	}
	return nil
}

func parseSize(s string) (int64, error) {
	s = strings.TrimSpace(strings.ToUpper(s))
	mult := int64(1)
	for suf, m := range map[string]int64{"K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40} {
		if strings.HasSuffix(s, suf) {
			s, mult = strings.TrimSuffix(s, suf), m
		}
	}
	v, err := strconv.ParseInt(s, 10, 64)
	return v * mult, err
}

// setMemLimit gives the Go runtime a soft memory limit of 85% of the
// cgroup's memory.max (unless GOMEMLIMIT is set): the heap's garbage then
// goes before the cgroup's OOM kill does. Without it the runtime collects
// only when the heap doubles, so a live heap of 1.5 GiB under a 3 GiB cap
// was enough to be killed.
func setMemLimit() {
	if os.Getenv("GOMEMLIMIT") != "" {
		return
	}
	lim := cgroupMemMax()
	if lim <= 0 {
		return
	}
	debug.SetMemoryLimit(lim / 100 * 85)
	log.Printf("metad memory: soft limit %d MiB (85%% of the cgroup's %d MiB)", lim/100*85>>20, lim>>20)
}

// cgroupMemMax is this process's cgroup v2 memory.max (0: none or unknown).
func cgroupMemMax() int64 {
	b, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return 0
	}
	for _, ln := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if p, ok := strings.CutPrefix(ln, "0::"); ok {
			v, err := os.ReadFile(filepath.Join("/sys/fs/cgroup", p, "memory.max"))
			if err != nil {
				return 0
			}
			n, err := strconv.ParseInt(strings.TrimSpace(string(v)), 10, 64)
			if err != nil { // "max"
				return 0
			}
			return n
		}
	}
	return 0
}

// runMetadKVCopy moves a stopped PostgreSQL store to another backend
// (metad.CopyFromPg), then checks every volume of the two through metad's
// read paths (metad.VerifyStores). Stop every metad of the source first;
// start them on the target only after it reports verified. Without -apply
// it checks the source, the target and their versions and counts.
func runMetadKVCopy(args []string) error {
	fs := flag.NewFlagSet("metad-kvcopy", flag.ExitOnError)
	from := fs.String("from", os.Getenv("SFS_PG_DSN"), "source PostgreSQL DSN (default $SFS_PG_DSN)")
	toKV := fs.String("to-kv", "fdb", "target store: fdb | pg")
	to := fs.String("to", "", "target FDB cluster file (default /etc/foundationdb/fdb.cluster) or pg DSN")
	apply := fs.Bool("apply", false, "copy and verify (default: check and count, change nothing)")
	verifyOnly := fs.Bool("verify-only", false, "only compare the two stores (a copy made before)")
	quiet := fs.Duration("quiet", 2*time.Minute, "refuse a source with a lease, lock or clock mark younger than this")
	prefixes := fs.String("prefix", "", "metad prefixes to verify, comma-separated (default: those of the copied volumes)")
	noFork := fs.Bool("no-fork", false, "skip the fork check of the verify")
	par := fs.Int("parallel", 4, "volumes verified at once")
	noVerify := fs.Bool("no-verify", false, "with -apply: stop after the copy and its byte read-back (digest), without the semantic verify (it reads every volume through metad: minutes on a large store)")
	fs.Parse(args)
	dst, err := metad.OpenKV(*toKV, *to)
	if err != nil {
		return fmt.Errorf("target: %w", err)
	}
	defer dst.Close()
	var pf []string
	if *prefixes != "" {
		pf = strings.Split(*prefixes, ",")
	}
	if !*verifyOnly {
		st, err := metad.CopyFromPg(context.Background(), *from, dst, metad.CopyOptions{Apply: *apply, Quiet: *quiet})
		// a refusal before the source was read (a metad connected) has no
		// stamp: an advance printed from it would be below the source
		if st.Mode != "" {
			fmt.Printf("source: mode %s, stamp %d, %d volumes %v; %d kv rows, %d kvd rows folded into %d keys (%d kvd only), %d heads, %d backend keys skipped\n",
				st.Mode, st.SrcStamp, st.Volumes, st.Prefixes, st.KVRows, st.KVDRows, st.DeltaKeys, st.DeltaOnly, st.Heads, st.Skipped)
			fmt.Printf("target: version %d (advance to %d: fdbcli --exec 'advanceversion %d')\n", st.DstVersion, st.AdvanceTo(), st.AdvanceTo())
		}
		if err != nil {
			return err
		}
		what := "dry run: would copy"
		if *apply {
			what = "copied and read back"
		}
		fmt.Printf("%s %d keys, %d bytes, digest %s\n", what, st.Keys, st.Bytes, st.Digest)
		if !*apply {
			return nil
		}
		if *noVerify {
			fmt.Println("copied: the target holds exactly the exported keys (digest read back); semantic verify skipped (-no-verify)")
			return nil
		}
		if pf == nil {
			pf = st.Prefixes
		}
	}
	src, err := metad.OpenKV("pg", *from)
	if err != nil {
		return fmt.Errorf("source: %w", err)
	}
	defer src.Close()
	rep, err := metad.VerifyStores(src, dst, metad.VerifyOptions{Prefixes: pf, NoFork: *noFork, Parallel: *par})
	fmt.Printf("verify: %d volumes, %d dirs, %d inodes, %d snapshots, %d forks, %d counters, %d rows: %d differences\n",
		rep.Volumes, rep.Dirs, rep.Inodes, rep.Snapshots, rep.Forks, rep.Counters, rep.Rows, rep.Differences)
	for _, s := range rep.Samples {
		fmt.Println("  " + s)
	}
	if err != nil {
		return err
	}
	fmt.Println("verified: the target serves the same volumes")
	return nil
}
