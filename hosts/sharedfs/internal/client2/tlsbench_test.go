package client2

import (
	"bytes"
	crand "crypto/rand"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/sfstls"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestTLSCostBench measures a client of a real metad (another network
// namespace, another binary) with and without TLS. Run by hand:
//
//	SFS_TLS_BENCH_OPS=10.251.0.2:7600 [SFS_TLS_BENCH_PINS=pins.pem] [SFS_TLS_BENCH_N=2000] \
//	  [SFS_TLS_BENCH_CONNS=200] [SFS_TLS_BENCH_MIB=256] [SFS_TLS_BENCH_ARM=label] \
//	  go test ./internal/client2 -run TestTLSCostBench -count=1 -v
//
// It prints one JSON line: connect (dial + TLS + hello) latency, create and
// server-lookup latency with leases off (every op a round trip to metad),
// and chunk write (create + fsync) and cold read throughput of incompressible
// 16 MiB files.
func TestTLSCostBench(t *testing.T) {
	ops := os.Getenv("SFS_TLS_BENCH_OPS")
	if ops == "" {
		t.Skip("SFS_TLS_BENCH_OPS not set: a by-hand measurement")
	}
	n, conns, mib := benchEnvInt("SFS_TLS_BENCH_N", 2000), benchEnvInt("SFS_TLS_BENCH_CONNS", 200), benchEnvInt("SFS_TLS_BENCH_MIB", 256)
	host, _, _ := net.SplitHostPort(ops)
	cfg := Config{Metad: ops, HTTP: net.JoinHostPort(host, strconv.Itoa(wire2.HTTPPort)), Vol: fmt.Sprintf("bench%d", time.Now().UnixNano()),
		Mountpoint: "/x", NoLeases: true, ReqTimeout: 30 * time.Second}
	if p := os.Getenv("SFS_TLS_BENCH_PINS"); p != "" {
		pins, err := sfstls.OpenPins(p)
		if err != nil {
			t.Fatal(err)
		}
		cfg.TLS = pins
	}
	open := func(id string) (*Client, time.Duration) {
		c2 := cfg
		c2.ID, c2.Cache = id, t.TempDir()
		t0 := time.Now()
		c, err := New(c2)
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return c, time.Since(t0)
	}
	out := map[string]any{"arm": os.Getenv("SFS_TLS_BENCH_ARM"), "tls": cfg.TLS != nil, "n": n, "conns": conns, "mib": mib}

	var connect []time.Duration
	for i := 0; i < conns; i++ {
		c, d := open(fmt.Sprintf("bench/conn%d", i))
		connect = append(connect, d)
		c.Close()
	}
	out["connect"] = benchPcts(connect)

	c, _ := open("bench/w")
	defer c.Close()
	dir, e := c.LibMkdir(wire2.RootIno, "small")
	if e != 0 {
		t.Fatal(e)
	}
	body := bytes.Repeat([]byte("x"), 1024)
	var create, lookup []time.Duration
	for i := 0; i < n; i++ {
		t0 := time.Now()
		if _, e := c.LibCreateFile(dir, "f"+strconv.Itoa(i), body); e != 0 {
			t.Fatalf("create %d: %v", i, e)
		}
		create = append(create, time.Since(t0))
	}
	for i := 0; i < n; i++ {
		t0 := time.Now()
		if _, e := c.LibServerLookup(dir, "f"+strconv.Itoa(i)); e != 0 {
			t.Fatalf("lookup %d: %v", i, e)
		}
		lookup = append(lookup, time.Since(t0))
	}
	out["create_1k"], out["lookup"] = benchPcts(create), benchPcts(lookup)

	const fileMiB = 16
	files := max(1, mib/fileMiB)
	data := make([][]byte, files)
	for i := range data {
		data[i] = make([]byte, fileMiB<<20)
		crand.Read(data[i])
	}
	cpu0 := benchCPU()
	t0 := time.Now()
	for i, d := range data {
		ino, e := c.LibCreateFile(wire2.RootIno, "big"+strconv.Itoa(i), d)
		if e != 0 {
			t.Fatalf("big %d: %v", i, e)
		}
		if e := c.LibFsync(ino); e != 0 {
			t.Fatalf("fsync %d: %v", i, e)
		}
	}
	out["write_mib_s"] = float64(files*fileMiB) / time.Since(t0).Seconds()
	out["write_client_cpu_ms_per_mib"] = float64((benchCPU() - cpu0).Milliseconds()) / float64(files*fileMiB)

	r, _ := open("bench/r")
	defer r.Close()
	cpu0 = benchCPU()
	t0 = time.Now()
	for i, d := range data {
		f, e := r.OpenName(wire2.RootIno, "big"+strconv.Itoa(i), false)
		if e != 0 {
			t.Fatalf("open big %d: %v", i, e)
		}
		got, _, e := f.ReadAll()
		f.Close()
		if e != 0 || !bytes.Equal(got, d) {
			t.Fatalf("read big %d: %v", i, e)
		}
	}
	out["read_mib_s"] = float64(files*fileMiB) / time.Since(t0).Seconds()
	out["read_client_cpu_ms_per_mib"] = float64((benchCPU() - cpu0).Milliseconds()) / float64(files*fileMiB)
	b, _ := json.Marshal(out)
	fmt.Printf("TLSBENCH %s\n", b)
}

// benchCPU: this process's user + system CPU time so far.
func benchCPU() time.Duration {
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	return time.Duration(ru.Utime.Nano() + ru.Stime.Nano())
}

func benchEnvInt(k string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(k)); err == nil && v > 0 {
		return v
	}
	return def
}

// benchPcts: p50, p99 and mean in microseconds.
func benchPcts(d []time.Duration) map[string]float64 {
	s := append([]time.Duration(nil), d...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	var sum time.Duration
	for _, x := range s {
		sum += x
	}
	at := func(p float64) float64 { return float64(s[min(len(s)-1, int(p*float64(len(s))))].Microseconds()) }
	return map[string]float64{"p50_us": at(0.50), "p99_us": at(0.99), "mean_us": float64(sum.Microseconds()) / float64(len(s))}
}
