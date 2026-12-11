// volcheck is a model-based history checker for volumes.
//
// run drives random operations against volumes through a control plane
// (file writes and deletes in mounted sandboxes, explicit commits, pulls,
// stop/start, forks, restores, file API writes, several writers on one
// volume) while injecting faults on the hosts over ssh, and records every
// operation with its answer. dump waits for the volumes to settle and copies
// their commit rows. scan (on a host, with its PT_S3_* settings) reads every
// one of those commits from S3 alone, bypassing L1 and L2, and records each
// file's token and whether its bytes are exact. check replays the history
// against the model and lists anomalies with what is needed to reproduce them.
//
//	volcheck run   -out DIR [-duration 1h -families 3 -writers 3 -faults kill-vold,s3-block,...]
//	volcheck dump  -out DIR            (DATABASE_URL of the control plane)
//	volcheck scan  -in DIR/commits.jsonl -out DIR/trees.jsonl   (on a host)
//	volcheck check -dir DIR
//	volcheck fault -host jang -kind l2-restart
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

var sshKey = os.ExpandEnv("$HOME/.ssh/id_ed25519")

func keyFrom(file string) string {
	if k := os.Getenv("VOLCHECK_KEY"); k != "" {
		return k
	}
	b, err := os.ReadFile(file)
	if err != nil {
		log.Fatalf("api key: set VOLCHECK_KEY or -keyfile: %v", err)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(l, "GV_API_KEY="); ok {
			return strings.Trim(v, "\"' \r")
		}
	}
	log.Fatalf("no GV_API_KEY in %s", file)
	return ""
}

func main() {
	log.SetFlags(log.Ltime | log.Lmicroseconds)
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: volcheck run|dump|scan|check|fault [flags]")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	cmd, args := os.Args[1], os.Args[2:]
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	switch cmd {
	case "run":
		cp := fs.String("cp", "http://localhost:3192", "control plane URL")
		keyfile := fs.String("keyfile", "", "env file holding GV_API_KEY")
		out := fs.String("out", "", "output directory")
		fams := fs.Int("families", 3, "volumes")
		writers := fs.Int("writers", 3, "mounted sandboxes per volume")
		tpls := fs.String("templates", "gv-base-h1,gv-base-h2", "templates to spread sandboxes over")
		dur := fs.Duration("duration", time.Hour, "workload duration")
		paths := fs.Int("paths", 24, "file names per volume")
		faults := fs.String("faults", "", "fault kinds in rotation: kill-vold,kill-agent,kill-both,stop-vold,l2-restart,l2-kill,s3-block,cp-block")
		every := fs.Duration("fault-every", 4*time.Minute, "mean time between faults")
		fhosts := fs.String("fault-hosts", "allen-metal,jang", "hosts faults may hit")
		cpAddr := fs.String("cp-addr", "100.90.243.126", "the control plane's address as the hosts see it (cp-block)")
		seed := fs.Int64("seed", time.Now().UnixNano()%1e9, "random seed")
		ss := fs.Float64("stopstart", 0.02, "share of operations that stop and start the sandbox")
		prefix := fs.String("prefix", "", "name prefix (default e7-<time>)")
		modes := fs.String("modes", "git,drive", "sync modes the volumes take in turn")
		gate := fs.String("fault-gate", "", "start faults only once this file exists")
		fs.Parse(args)
		if *out == "" {
			log.Fatal("-out is required")
		}
		if *prefix == "" {
			*prefix = "e7-" + time.Now().UTC().Format("0102-1504")
		}
		a := &api{base: *cp, key: keyFrom(*keyfile), hc: &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 64}}}
		cfg := runCfg{Families: *fams, Writers: *writers, Templates: strings.Split(*tpls, ","), Duration: *dur, Paths: *paths,
			FaultEvery: *every, FaultHosts: strings.Split(*fhosts, ","), CPAddr: *cpAddr, Out: *out, Seed: *seed, StopStart: *ss, Prefix: *prefix, FaultGate: *gate}
		for _, m := range strings.Split(*modes, ",") {
			// Short names: "p" (private working copies, sync_mode git) and "d" (drive).
			cfg.Modes = append(cfg.Modes, map[string]string{"p": "git", "d": "drive"}[m]+map[bool]string{true: m}[m != "p" && m != "d"])
		}
		if *faults != "" {
			cfg.Faults = strings.Split(*faults, ",")
		}
		log.Printf("run %s seed %d", *prefix, *seed)
		if err := runMain(ctx, a, cfg); err != nil {
			log.Fatal(err)
		}
	case "dump":
		out := fs.String("out", "", "run directory (reads run.json, writes commits.jsonl)")
		wait := fs.Duration("wait", 20*time.Minute, "how long to wait for every commit to reach S3")
		fs.Parse(args)
		if err := dumpMain(ctx, *out, *wait); err != nil {
			log.Fatal(err)
		}
	case "scan":
		in := fs.String("in", "commits.jsonl", "commit rows")
		out := fs.String("out", "trees.jsonl", "trees, appended")
		w := fs.Int("workers", 8, "commits read at once")
		fs.Parse(args)
		if err := scanMain(ctx, *in, *out, *w); err != nil {
			log.Fatal(err)
		}
	case "check":
		dir := fs.String("dir", "", "run directory")
		fs.Parse(args)
		c, err := checkMain(*dir)
		if err != nil {
			log.Fatal(err)
		}
		c.report(os.Stdout)
		b, _ := json.MarshalIndent(c.anoms, "", "  ")
		_ = os.WriteFile(filepath.Join(*dir, "anomalies.json"), b, 0o644)
		if len(c.anoms) > 0 {
			os.Exit(1)
		}
	case "cleanup":
		cp := fs.String("cp", "http://localhost:3192", "control plane URL")
		keyfile := fs.String("keyfile", "", "env file holding GV_API_KEY")
		dir := fs.String("dir", "", "run directory (reads run.json)")
		extra := fs.String("sandboxes", "", "more sandbox ids, comma separated")
		fs.Parse(args)
		a := &api{base: *cp, key: keyFrom(*keyfile), hc: http.DefaultClient}
		var ids []string
		if *dir != "" {
			b, err := os.ReadFile(filepath.Join(*dir, "run.json"))
			if err != nil {
				log.Fatal(err)
			}
			var meta struct {
				Sandboxes []string `json:"sandboxes"`
			}
			_ = json.Unmarshal(b, &meta)
			ids = meta.Sandboxes
		}
		if *extra != "" {
			ids = append(ids, strings.Split(*extra, ",")...)
		}
		for _, id := range ids {
			log.Printf("delete %s: %v", id, a.deleteSandbox(ctx, id))
		}
	case "fault":
		host := fs.String("host", "", "allen-metal|jang")
		kind := fs.String("kind", "status", "fault kind")
		secs := fs.Int("secs", 30, "duration for timed faults")
		cpAddr := fs.String("cp-addr", "100.90.243.126", "control plane address as the hosts see it")
		fs.Parse(args)
		out, err := runFault(ctx, *host, *kind, *secs, *cpAddr)
		fmt.Println(out)
		if err != nil {
			log.Fatal(err)
		}
	default:
		log.Fatalf("unknown command %s", cmd)
	}
}

const dumpQuery = `select row_to_json(t) from (
  select c.id, c.volume_id, c.org_id, c.kind, c.seq, c.on_head, coalesce(c.parent_id,'') parent_id, coalesce(c.base_id,'') base_id,
         c.merged_from, coalesce(c.mount_id,'') mount_id, coalesce(c.sandbox_id,'') sandbox_id, c.sub_path, c.image_sha,
         coalesce(c.index_sha,'') index_sha, c.size_bytes, c.s3_written, c.meta_flushed, c.purged_at is not null as purged,
         to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') created_at, c.file_count
  from volume_commits c where c.volume_id = any(string_to_array(:'vols', ','))
  order by c.volume_id, c.created_at) t`

const pendingQuery = `select count(*) filter (where not s3_written), count(*) filter (where not meta_flushed), count(*) filter (where index_sha is null), count(*)
  from volume_commits where volume_id = any(string_to_array(:'vols', ',')) and purged_at is null`

func psql(ctx context.Context, q, vols string) (string, error) {
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		return "", fmt.Errorf("DATABASE_URL is not set")
	}
	cmd := exec.CommandContext(ctx, "psql", url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "vols="+vols)
	cmd.Stdin = strings.NewReader("BEGIN READ ONLY;\n" + q + ";\nROLLBACK;\n")
	b, err := cmd.Output()
	if ee, ok := err.(*exec.ExitError); ok {
		return string(b), fmt.Errorf("psql: %v: %s", err, ee.Stderr)
	}
	return string(b), err
}

func dumpMain(ctx context.Context, dir string, wait time.Duration) error {
	b, err := os.ReadFile(filepath.Join(dir, "run.json"))
	if err != nil {
		return err
	}
	var meta struct {
		Volumes []string `json:"volumes"`
	}
	if err := json.Unmarshal(b, &meta); err != nil {
		return err
	}
	vols := strings.Join(meta.Volumes, ",")
	end := time.Now().Add(wait)
	for {
		out, err := psql(ctx, pendingQuery, vols)
		if err != nil {
			return err
		}
		f := strings.Split(strings.TrimSpace(out), "|")
		log.Printf("pending: not in S3 %s, meta not flushed %s, no index %s, of %s commits", f[0], f[1], f[2], f[3])
		if (f[0] == "0" && f[1] == "0" && f[2] == "0") || time.Now().After(end) {
			break
		}
		time.Sleep(15 * time.Second)
	}
	out, err := psql(ctx, dumpQuery, vols)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "commits.jsonl"), []byte(out), 0o644)
}
