package nodefs

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestNodefsFio runs fio through a guest mount and on the host root directly:
// sequential write (with the final fsync) and read of 1 GiB, and 4 KiB
// direct random reads and writes at queue depth 16 (libaio). It is a
// measurement, not a check. Run it as root with fio installed:
//
//	NODEFS_BENCH=1 [NODEFS_BENCH_ROOT=/some/dir] go test ./internal/nodefs/ -run TestNodefsFio -v
//
// NODEFS_BENCH_ROOT serves an existing directory (a shared-volume mount, say)
// instead of a temp dir.
func TestNodefsFio(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	if _, err := exec.LookPath("fio"); err != nil {
		t.Skip("no fio")
	}
	needFuse(t)
	root := os.Getenv("NODEFS_BENCH_ROOT")
	if root == "" {
		root = t.TempDir()
	} else {
		root, _ = os.MkdirTemp(root, "nodefs-fio-")
		t.Cleanup(func() { os.RemoveAll(root) })
	}
	g := mountGuest(t, newTestHub(), Options{Root: root})
	size := os.Getenv("NODEFS_BENCH_SIZE")
	if size == "" {
		size = "1g"
	}
	jobs := []struct {
		name string
		args []string
	}{
		{"seqwrite+fsync", []string{"--rw=write", "--bs=1m", "--size=" + size, "--end_fsync=1", "--ioengine=psync"}},
		{"seqread(cold)", []string{"--rw=read", "--bs=1m", "--size=" + size, "--ioengine=psync", "--invalidate=1"}},
		{"randread4k qd16", []string{"--rw=randread", "--bs=4k", "--size=256m", "--ioengine=libaio", "--iodepth=16", "--direct=1", "--runtime=8", "--time_based"}},
		{"randwrite4k qd16", []string{"--rw=randwrite", "--bs=4k", "--size=256m", "--ioengine=libaio", "--iodepth=16", "--direct=1", "--runtime=8", "--time_based"}},
	}
	only := os.Getenv("NODEFS_BENCH_JOBS") // a substring of the job names to run
	for _, where := range []struct{ name, dir string }{{"guest", g.mnt}, {"host", root}} {
		for _, j := range jobs {
			if only != "" && !strings.Contains(j.name, only) {
				continue
			}
			args := append([]string{"--name=b", "--filename=" + filepath.Join(where.dir, "fio.dat"), "--output-format=json"}, j.args...)
			if j.name == "seqread(cold)" {
				exec.Command("sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches").Run()
			}
			out, err := exec.Command("fio", args...).Output()
			if err != nil {
				t.Fatalf("%s %s: %v\n%s", where.name, j.name, err, out)
			}
			var r struct {
				Jobs []struct {
					Read, Write struct {
						BW   float64 `json:"bw_bytes"`
						IOPS float64 `json:"iops"`
					}
				}
			}
			if err := json.Unmarshal(out, &r); err != nil || len(r.Jobs) == 0 {
				t.Fatalf("fio output: %v", err)
			}
			bw, iops := r.Jobs[0].Read.BW+r.Jobs[0].Write.BW, r.Jobs[0].Read.IOPS+r.Jobs[0].Write.IOPS
			t.Logf("%-6s %-18s %8.0f MB/s %9.0f IOPS", where.name, j.name, bw/1e6, iops)
		}
		os.Remove(filepath.Join(where.dir, "fio.dat"))
	}
}
