// netblast: TCP sink / multi-stream TCP sender with per-socket TCP_INFO, and a UDP blaster
// (optionally UDP GSO, one qdisc operation per ~60 KB like TSO TCP). Lane egress-shape proof.
//   netblast sink -l 192.168.239.233:29991
//   netblast tcp -c 192.168.239.233:29991 -P 8 -t 20s -label x        -> one JSON line
//   netblast udp -c 192.168.239.233:29991 -P 4 -gso 1400 -t 15s       -> one JSON line
// Build: CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOFLAGS=-mod=mod go build
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: netblast sink|tcp|udp ...")
		os.Exit(2)
	}
	mode := os.Args[1]
	fs := flag.NewFlagSet(mode, flag.ExitOnError)
	listen := fs.String("l", ":5299", "listen")
	conn := fs.String("c", "", "connect")
	par := fs.Int("P", 8, "streams")
	dur := fs.Duration("t", 20*time.Second, "duration")
	label := fs.String("label", "", "label")
	src := fs.String("B", "", "bind source IP")
	gso := fs.Int("gso", 0, "udp: UDP_SEGMENT size (0 = off); writes 44 segments per call")
	fs.Parse(os.Args[2:])
	switch mode {
	case "sink":
		ln, err := net.Listen("tcp", *listen)
		if err != nil {
			panic(err)
		}
		go func() {
			pc, err := net.ListenPacket("udp", *listen)
			if err != nil {
				return
			}
			buf := make([]byte, 65536)
			for {
				if _, _, err := pc.ReadFrom(buf); err != nil {
					return
				}
			}
		}()
		for {
			c, err := ln.Accept()
			if err != nil {
				continue
			}
			go func(c net.Conn) { io.Copy(io.Discard, c); c.Close() }(c)
		}
	case "tcp":
		var total atomic.Int64
		var wg sync.WaitGroup
		var mu sync.Mutex
		var segs, retr, rtts uint64
		d := net.Dialer{Timeout: 5 * time.Second}
		if *src != "" {
			d.LocalAddr = &net.TCPAddr{IP: net.ParseIP(*src)}
		}
		start := time.Now()
		end := start.Add(*dur)
		errs := 0
		for i := 0; i < *par; i++ {
			c, err := d.Dial("tcp", *conn)
			if err != nil {
				errs++
				continue
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				buf := make([]byte, 1<<20)
				for time.Now().Before(end) {
					c.SetWriteDeadline(end)
					n, err := c.Write(buf)
					total.Add(int64(n))
					if err != nil {
						break
					}
				}
				raw, _ := c.(*net.TCPConn).SyscallConn()
				raw.Control(func(fd uintptr) {
					ti, err := unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
					if err == nil {
						mu.Lock()
						segs += uint64(ti.Segs_out)
						retr += uint64(ti.Total_retrans)
						rtts += uint64(ti.Rtt)
						mu.Unlock()
					}
				})
				c.Close()
			}(c)
		}
		wg.Wait()
		secs := time.Since(start).Seconds()
		res := map[string]any{"label": *label, "mode": "tcp", "dst": *conn, "streams": *par, "errs": errs,
			"secs": secs, "bytes": total.Load(), "mbit": float64(total.Load()) * 8 / secs / 1e6,
			"segs_out": segs, "retrans": retr, "retr_pct": 100 * float64(retr) / float64(max(segs, 1)),
			"rtt_us_avg": rtts / uint64(max(*par-errs, 1)), "ts": time.Now().UTC().Format(time.RFC3339)}
		b, _ := json.Marshal(res)
		fmt.Println(string(b))
	case "udp":
		var total, pkts atomic.Int64
		var wg sync.WaitGroup
		end := time.Now().Add(*dur)
		start := time.Now()
		for i := 0; i < *par; i++ {
			c, err := net.Dial("udp", *conn)
			if err != nil {
				panic(err)
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				buf := make([]byte, 1400)
				if *gso > 0 {
					buf = make([]byte, *gso*44)
					raw, _ := c.(*net.UDPConn).SyscallConn()
					raw.Control(func(fd uintptr) {
						if err := unix.SetsockoptInt(int(fd), unix.IPPROTO_UDP, unix.UDP_SEGMENT, *gso); err != nil {
							panic(err)
						}
					})
				}
				for time.Now().Before(end) {
					n, err := c.Write(buf)
					if err == nil {
						total.Add(int64(n))
						pkts.Add(1)
					}
				}
				c.Close()
			}(c)
		}
		wg.Wait()
		secs := time.Since(start).Seconds()
		b, _ := json.Marshal(map[string]any{"label": *label, "mode": "udp", "dst": *conn, "secs": secs, "pkts": pkts.Load(),
			"mbit_payload": float64(total.Load()) * 8 / secs / 1e6, "gso": *gso, "streams": *par})
		fmt.Println(string(b))
	}
}
