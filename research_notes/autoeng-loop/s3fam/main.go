// s3fam: S3 goodput / loss / latency by IP family, with the host-agent's own client
// shape (minio-go v7.0.66, minio.DefaultTransport, MaxIdleConnsPerHost=256).
//
// Credentials come from an env file (PT_S3_* lines, the host-agent's host.env);
// nothing secret is printed or put in argv.
//
//	s3fam -env /etc/platinum/host.env -prefix nettest-s3v4/ setup
//	s3fam ... -family 4 -op put  -streams 16 -size 64MiB -total 2GiB
//	s3fam ... -family 6 -op get  -streams 1 ...
//	s3fam ... -family 4 -op chunk -streams 64 -size 1MiB -n 1024
//	s3fam ... cleanup
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	"golang.org/x/sys/unix"
)

type tcpAgg struct {
	mu                                 sync.Mutex
	conns                              int
	segsOut, dataSegsOut, retrans      uint64
	bytesSent, bytesRetrans, bytesRecv uint64
	dataSegsIn, ooo                    uint64
	rtts                               []float64
	peers                              map[string]int
}

var agg = &tcpAgg{peers: map[string]int{}}

type infoConn struct {
	net.Conn
	once sync.Once
}

func readInfo(c net.Conn) (*unix.TCPInfo, error) {
	tc, ok := c.(*net.TCPConn)
	if !ok {
		return nil, fmt.Errorf("not tcp")
	}
	rc, err := tc.SyscallConn()
	if err != nil {
		return nil, err
	}
	var ti *unix.TCPInfo
	var gerr error
	if err := rc.Control(func(fd uintptr) { ti, gerr = unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO) }); err != nil {
		return nil, err
	}
	return ti, gerr
}

func (c *infoConn) record() {
	c.once.Do(func() {
		ti, err := readInfo(c.Conn)
		if err != nil || ti == nil {
			return
		}
		agg.mu.Lock()
		defer agg.mu.Unlock()
		agg.conns++
		agg.segsOut += uint64(ti.Segs_out)
		agg.dataSegsOut += uint64(ti.Data_segs_out)
		agg.retrans += uint64(ti.Total_retrans)
		agg.bytesSent += ti.Bytes_sent
		agg.bytesRetrans += ti.Bytes_retrans
		agg.bytesRecv += ti.Bytes_received
		agg.dataSegsIn += uint64(ti.Data_segs_in)
		agg.ooo += uint64(ti.Rcv_ooopack)
		agg.rtts = append(agg.rtts, float64(ti.Rtt)/1000)
		agg.peers[c.Conn.RemoteAddr().String()]++
	})
}

func (c *infoConn) Close() error { c.record(); return c.Conn.Close() }

var (
	liveMu sync.Mutex
	live   []*infoConn
)

func newClient(env map[string]string, family string) (*minio.Client, *minio.Client, func(), error) {
	tr, err := minio.DefaultTransport(true)
	if err != nil {
		return nil, nil, nil, err
	}
	tr.MaxIdleConnsPerHost = 256
	d := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	network := "tcp"
	switch family {
	case "4":
		network = "tcp4"
	case "6":
		network = "tcp6"
	}
	tr.DialContext = func(ctx context.Context, _ string, addr string) (net.Conn, error) {
		c, err := d.DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		ic := &infoConn{Conn: c}
		liveMu.Lock()
		live = append(live, ic)
		liveMu.Unlock()
		return ic, nil
	}
	ep := strings.TrimPrefix(strings.TrimPrefix(env["PT_S3_ENDPOINT"], "https://"), "http://")
	ep = strings.TrimRight(ep, "/")
	mc, err := minio.New(ep, &minio.Options{
		Creds:     credentials.NewStaticV4(env["PT_S3_ACCESS_KEY"], env["PT_S3_SECRET_KEY"], ""),
		Secure:    true,
		Region:    env["PT_S3_REGION"],
		Transport: tr,
	})
	flush := func() {
		liveMu.Lock()
		for _, c := range live {
			c.record()
		}
		live = nil
		liveMu.Unlock()
		tr.CloseIdleConnections()
	}
	return mc, nil, flush, err
}

func readEnv(path string) (map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	out := map[string]string{}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		ln := strings.TrimSpace(sc.Text())
		if !strings.HasPrefix(ln, "PT_S3_") {
			continue
		}
		k, v, ok := strings.Cut(ln, "=")
		if !ok {
			continue
		}
		v = strings.Trim(v, `"'`)
		out[k] = v
	}
	return out, sc.Err()
}

func parseSize(s string) int64 {
	s = strings.TrimSpace(s)
	mul := int64(1)
	for suf, m := range map[string]int64{"KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30} {
		if strings.HasSuffix(s, suf) {
			mul = m
			s = strings.TrimSuffix(s, suf)
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		panic(err)
	}
	return n * mul
}

type snmp struct{ out, retr uint64 }

func readSnmp() snmp {
	b, _ := os.ReadFile("/proc/net/snmp")
	lines := strings.Split(string(b), "\n")
	var s snmp
	for i := 0; i+1 < len(lines); i++ {
		if strings.HasPrefix(lines[i], "Tcp:") && strings.HasPrefix(lines[i+1], "Tcp:") {
			h := strings.Fields(lines[i])
			v := strings.Fields(lines[i+1])
			for j := range h {
				if j >= len(v) {
					break
				}
				n, _ := strconv.ParseUint(v[j], 10, 64)
				switch h[j] {
				case "OutSegs":
					s.out = n
				case "RetransSegs":
					s.retr = n
				}
			}
			break
		}
	}
	return s
}

func pct(xs []float64, p float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	i := int(p * float64(len(s)-1))
	return s[i]
}

func main() {
	envPath := flag.String("env", "/etc/platinum/host.env", "env file with PT_S3_*")
	bucketOverride := flag.String("bucket", "", "bucket (default PT_S3_BUCKET)")
	prefix := flag.String("prefix", "nettest-s3v4/", "key prefix")
	family := flag.String("family", "auto", "4|6|auto")
	op := flag.String("op", "", "put|get|chunk")
	streams := flag.Int("streams", 1, "concurrent requests")
	sizeS := flag.String("size", "64MiB", "object size per request")
	totalS := flag.String("total", "1GiB", "total bytes for put/get")
	n := flag.Int("n", 512, "chunk GETs")
	label := flag.String("label", "", "label")
	setChunks := flag.Int("setup-chunks", 1024, "1 MiB objects to create")
	setChunks4 := flag.Int("setup-chunks4", 256, "4 MiB objects to create")
	flag.Parse()
	env, err := readEnv(*envPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "env:", err)
		os.Exit(2)
	}
	bucket := env["PT_S3_BUCKET"]
	if *bucketOverride != "" {
		bucket = *bucketOverride
	}
	cmd := flag.Arg(0)
	mc, _, flush, err := newClient(env, *family)
	if err != nil {
		fmt.Fprintln(os.Stderr, "client:", err)
		os.Exit(2)
	}
	ctx := context.Background()
	buf := make([]byte, 64<<20)
	rand.Read(buf)

	switch cmd {
	case "setup":
		// 1 MiB + 4 MiB "chunk" objects, 64 MiB "part" objects for GET throughput.
		var wg sync.WaitGroup
		jobs := make(chan [2]any)
		var fails int64
		for w := 0; w < 32; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for j := range jobs {
					key := j[0].(string)
					sz := j[1].(int64)
					off := (len(key) * 7919) % (len(buf) - int(sz) + 1)
					_, err := mc.PutObject(ctx, bucket, key, bytes.NewReader(buf[off:off+int(sz)]), sz, minio.PutObjectOptions{ContentType: "application/octet-stream", DisableMultipart: true})
					if err != nil {
						atomic.AddInt64(&fails, 1)
						fmt.Fprintln(os.Stderr, "put", key, err)
					}
				}
			}()
		}
		for i := 0; i < *setChunks; i++ {
			jobs <- [2]any{fmt.Sprintf("%sc1/%05d", *prefix, i), int64(1 << 20)}
		}
		for i := 0; i < *setChunks4; i++ {
			jobs <- [2]any{fmt.Sprintf("%sc4/%05d", *prefix, i), int64(4 << 20)}
		}
		for i := 0; i < 64; i++ {
			jobs <- [2]any{fmt.Sprintf("%sp64/%05d", *prefix, i), int64(64 << 20)}
		}
		close(jobs)
		wg.Wait()
		fmt.Printf("setup done fails=%d\n", fails)
		return
	case "cleanup":
		objs := mc.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: *prefix, Recursive: true})
		ch := make(chan minio.ObjectInfo)
		go func() {
			defer close(ch)
			for o := range objs {
				if o.Err == nil {
					ch <- o
				}
			}
		}()
		cnt := 0
		for e := range mc.RemoveObjects(ctx, bucket, ch, minio.RemoveObjectsOptions{}) {
			fmt.Fprintln(os.Stderr, "rm err", e.ObjectName, e.Err)
			cnt++
		}
		fmt.Printf("cleanup done errs=%d\n", cnt)
		return
	}

	size := parseSize(*sizeS)
	total := parseSize(*totalS)
	var keys []string
	switch *op {
	case "put":
		cnt := int(total / size)
		for i := 0; i < cnt; i++ {
			keys = append(keys, fmt.Sprintf("%sput-%s/%05d", *prefix, *label, i))
		}
	case "get":
		cnt := int(total / size)
		for i := 0; i < cnt; i++ {
			keys = append(keys, fmt.Sprintf("%sp64/%05d", *prefix, i%64))
		}
	case "chunk":
		dir, mod := "c1", *setChunks
		if size == 4<<20 {
			dir, mod = "c4", *setChunks4
		}
		// rotate start so consecutive runs don't read the same keys first
		start := int(time.Now().UnixNano()/1e6) % mod
		for i := 0; i < *n; i++ {
			keys = append(keys, fmt.Sprintf("%s%s/%05d", *prefix, dir, (start+i)%mod))
		}
	default:
		fmt.Fprintln(os.Stderr, "unknown op")
		os.Exit(2)
	}

	// warm one connection (DNS + TLS) outside the measurement? No: host-agent pays it too,
	// but with a pooled transport only once per conn. Measure as-is.
	s0 := readSnmp()
	var mu sync.Mutex
	var lats []float64
	var bytesDone int64
	var errs int64
	jobs := make(chan string)
	var wg sync.WaitGroup
	t0 := time.Now()
	for w := 0; w < *streams; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for key := range jobs {
				st := time.Now()
				var nb int64
				var err error
				switch *op {
				case "put":
					_, err = mc.PutObject(ctx, bucket, key, bytes.NewReader(buf[:size]), size, minio.PutObjectOptions{ContentType: "application/octet-stream", DisableMultipart: true})
					if err == nil {
						nb = size
					}
				default:
					var obj *minio.Object
					obj, err = mc.GetObject(ctx, bucket, key, minio.GetObjectOptions{})
					if err == nil {
						nb, err = io.Copy(io.Discard, obj)
						obj.Close()
					}
				}
				el := time.Since(st).Seconds() * 1000
				if err != nil {
					atomic.AddInt64(&errs, 1)
					fmt.Fprintln(os.Stderr, *op, key, err)
					continue
				}
				atomic.AddInt64(&bytesDone, nb)
				mu.Lock()
				lats = append(lats, el)
				mu.Unlock()
			}
		}()
	}
	for _, k := range keys {
		jobs <- k
	}
	close(jobs)
	wg.Wait()
	secs := time.Since(t0).Seconds()
	s1 := readSnmp()
	flush()
	agg.mu.Lock()
	peers := []string{}
	for p := range agg.peers {
		peers = append(peers, p)
	}
	sort.Strings(peers)
	res := map[string]any{
		"label": *label, "op": *op, "family": *family, "streams": *streams, "size": size,
		"reqs": len(lats), "errs": errs, "bytes": bytesDone, "secs": secs,
		"MBps":    float64(bytesDone) / secs / 1e6,
		"lat_p50": pct(lats, 0.5), "lat_p90": pct(lats, 0.9), "lat_p99": pct(lats, 0.99), "lat_max": pct(lats, 1),
		"conns": agg.conns, "data_segs_out": agg.dataSegsOut, "segs_out": agg.segsOut, "retrans": agg.retrans,
		"retr_pct":       100 * float64(agg.retrans) / float64(max64(agg.dataSegsOut, 1)),
		"bytes_retr_pct": 100 * float64(agg.bytesRetrans) / float64(max64(agg.bytesSent, 1)),
		"data_segs_in":   agg.dataSegsIn, "rcv_ooo": agg.ooo,
		"ooo_pct":    100 * float64(agg.ooo) / float64(max64(agg.dataSegsIn, 1)),
		"bytes_sent": agg.bytesSent, "bytes_recv": agg.bytesRecv,
		"rtt_ms_p50": pct(agg.rtts, 0.5),
		"host_out":   s1.out - s0.out, "host_retr": s1.retr - s0.retr,
		"host_retr_pct": 100 * float64(s1.retr-s0.retr) / float64(max64(s1.out-s0.out, 1)),
		"peers":         peers, "ts": time.Now().UTC().Format(time.RFC3339),
	}
	agg.mu.Unlock()
	b, _ := json.Marshal(res)
	fmt.Println(string(b))
}

func max64(a, b uint64) uint64 {
	if a > b {
		return a
	}
	return b
}
