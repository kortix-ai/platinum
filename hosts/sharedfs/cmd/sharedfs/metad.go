package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/fileapi"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

func init() {
	register("metad", runMetad)
	register("metad-wipe", runMetadWipe)
	register("metad-kvbytes", runMetadKV)
	register("metad-gc", runMetadGC)
	register("metad-sweep", runMetadSweep)
	register("metad-reach", runMetadReach)
	register("metad-stamp", runMetadStamp)
}

// runMetadSweep runs the S3 sweep once (metad runs it every -sweep-every on
// its own; this is the by-hand run, e.g. -dry to see what it would do).
func runMetadSweep(args []string) error {
	fs := flag.NewFlagSet("metad-sweep", flag.ExitOnError)
	kvName := fs.String("kv", "pg", "store: pg | fdb")
	cluster := fs.String("cluster", os.Getenv("SFS_PG_DSN"), "pg DSN (default $SFS_PG_DSN) or FDB cluster file")
	prefix := fs.String("prefix", "sfs", "key prefix")
	ep := fs.String("s3-endpoint", "", "S3 endpoint URL; creds from env S3_ACCESS_KEY/S3_SECRET_KEY")
	region := fs.String("s3-region", "us-east-1", "S3 region")
	bucket := fs.String("s3-bucket", "", "S3 bucket")
	s3prefix := fs.String("s3-prefix", "", "key prefix inside the bucket")
	trash := fs.Duration("trash", 48*time.Hour, "trash window: objects and claims younger than this are kept, trash older than it is deleted")
	confirm := fs.Duration("confirm", time.Hour, "a candidate is deleted only by a run at least this long after the run that first found it unreachable")
	dry := fs.Bool("dry", false, "decide and count only")
	reachSQL := fs.String("reach-sql", "", "also keep the chunks this query returns on the -cluster Postgres (one column: hex text or 32-byte bytea), e.g. retained snapshots'")
	fs.Parse(args)
	if *reachSQL != "" {
		metad.RegisterReach("sql", metad.SQLReach(*cluster, *reachSQL))
	}
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
	c, err := metad.NewS3(*ep, *region, *bucket, *s3prefix, os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY"))
	if err != nil {
		return err
	}
	st, err := metad.Sweep(kv, *prefix, c, metad.SweepConfig{Trash: *trash, Confirm: *confirm, DryRun: *dry})
	b, _ := json.Marshal(st)
	fmt.Printf("sweep %s dry=%v: %s\n", *prefix, *dry, b)
	return err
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
	fs.Parse(args)
	if *vols == "" && !*all {
		return fmt.Errorf("-vol or -all required")
	}
	kv, err := metad.OpenKV(*kvName, *cluster)
	if err != nil {
		return err
	}
	defer kv.Close()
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
	fs.DurationVar(&cfg.SweepEvery, "sweep-every", 24*time.Hour, "run the S3 sweep this often (one metad of a prefix at a time; 0 = never)")
	fs.DurationVar(&cfg.SweepTrash, "sweep-trash", 48*time.Hour, "the sweep's trash window")
	reachSQL := fs.String("sweep-reach-sql", "", "the sweep also keeps the chunks this query returns on the metadata Postgres (one column: hex text or 32-byte bytea), e.g. retained snapshots'")
	fs.DurationVar(&cfg.GCKeep, "gc-keep", 24*time.Hour, "scheduled history GC: keep this much history (0 = no scheduled GC); snapshots and forks keep what they read")
	fs.DurationVar(&cfg.GCEvery, "gc-every", time.Hour, "scheduled history GC: one pass per this, across every metad of the store")
	cacheMax := fs.String("cache-max", "0", "local chunk cache size (e.g. 200G; 0 = unbounded)")
	filesAddr := fs.String("files", "", "serve the control plane's file API on this addr (\"\" = off); token from env SFS_FILES_TOKEN")
	filesCache := fs.String("files-cache", "", "data cache of the file API's writers (default: <chunks>/../files-cache)")
	fs.Parse(args)
	cfg.S3Access, cfg.S3Secret = os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY")
	if *reachSQL != "" {
		if cfg.KV != "pg" {
			return fmt.Errorf("-sweep-reach-sql needs -kv pg")
		}
		metad.RegisterReach("sql", metad.SQLReach(cfg.KVArg, *reachSQL))
	}
	// the secret shared with the control plane keys the host credentials
	// (metad/access.go); "cred" in -allow makes them required
	cfg.AccessSecret = os.Getenv("SFS_FILES_TOKEN")
	var err error
	if cfg.CacheMax, err = parseSize(*cacheMax); err != nil {
		return err
	}
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("metad %s", version)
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
	api, err := fileapi.New(fileapi.Config{
		Metad: loopbackOf(cfg.Listen), MetadHTTP: loopbackOf(cfg.HTTP),
		Token: cfg.AccessSecret, Cache: cache,
		Keys: access.NewKeyring(cfg.AccessSecret), RequireCred: metad.AllowRequiresCred(cfg.Allow),
	})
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
	go func() { log.Printf("metad file API stopped: %v", api.Serve(metad.WrapAllow(ln, allow, "files"))) }()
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
