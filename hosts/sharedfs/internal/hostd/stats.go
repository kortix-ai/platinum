package hostd

import (
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type stats struct {
	guests, sessions, mounts, passthrough    atomic.Int64
	reqs, resps, respsOut, resent, recalls   atomic.Int64
	upConnects, upLost                       atomic.Int64
	eventsIn, framesIn, eventsOut, framesOut atomic.Int64
	resyncsOut, catchups, catchupFails       atomic.Int64
	cacheHits, cacheMisses, cacheCoalesced   atomic.Int64
	cacheEvict, cacheServedBytes, chunkPuts  atomic.Int64
	upFetchBytes                             atomic.Int64
	eventsFiltered, heartbeats, lateEvents   atomic.Int64
	lateNops, interestAdds                   atomic.Int64
	interestOverflows                        atomic.Int64
	relayUs                                  hist // interest work per relayed response
	fwdQ                                     maxGauge

	fanUs   hist // upstream frame received -> written to a guest
	helloUs hist // guest hello -> HelloOK

	rmu                    sync.Mutex
	rateEvIn, rateEvOut    float64
	rateReqs, rateFrameOut float64
	cpuPct                 float64
}

type maxGauge struct{ v atomic.Int64 }

func (m *maxGauge) max(x int64) {
	for {
		o := m.v.Load()
		if x <= o || m.v.CompareAndSwap(o, x) {
			return
		}
	}
}

// hist: a ring of recent samples (µs).
type hist struct {
	mu sync.Mutex
	r  [16384]int64
	i  int
}

func (h *hist) add(d time.Duration) {
	h.mu.Lock()
	h.r[h.i%len(h.r)] = d.Microseconds()
	h.i++
	h.mu.Unlock()
}

func (h *hist) pcts() map[string]int64 {
	h.mu.Lock()
	n := h.i
	if n > len(h.r) {
		n = len(h.r)
	}
	xs := append([]int64(nil), h.r[:n]...)
	h.mu.Unlock()
	if n == 0 {
		return map[string]int64{"n": 0}
	}
	sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })
	return map[string]int64{"n": int64(n), "p50_us": xs[n/2], "p99_us": xs[n*99/100], "max_us": xs[n-1]}
}

func (s *stats) sampler(quit chan struct{}) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	pIn, pOut, pReq, pFr := s.eventsIn.Load(), s.eventsOut.Load(), s.reqs.Load(), s.framesOut.Load()
	pCPU, pT := cpuSeconds(), time.Now()
	for {
		select {
		case <-quit:
			return
		case now := <-t.C:
			in, out, rq, fr := s.eventsIn.Load(), s.eventsOut.Load(), s.reqs.Load(), s.framesOut.Load()
			cpu := cpuSeconds()
			dt := now.Sub(pT).Seconds()
			s.rmu.Lock()
			s.rateEvIn, s.rateEvOut = float64(in-pIn)/dt, float64(out-pOut)/dt
			s.rateReqs, s.rateFrameOut = float64(rq-pReq)/dt, float64(fr-pFr)/dt
			if cpu >= 0 && pCPU >= 0 {
				s.cpuPct = 100 * (cpu - pCPU) / dt
			}
			s.rmu.Unlock()
			pIn, pOut, pReq, pFr, pCPU, pT = in, out, rq, fr, cpu, now
		}
	}
}

// cpuSeconds: user+system CPU of this process (Linux /proc; -1 elsewhere).
func cpuSeconds() float64 {
	b, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return -1
	}
	s := string(b)
	i := strings.LastIndexByte(s, ')')
	f := strings.Fields(s[i+2:])
	if len(f) < 13 {
		return -1
	}
	u, _ := strconv.ParseFloat(f[11], 64)
	k, _ := strconv.ParseFloat(f[12], 64)
	return (u + k) / 100 // USER_HZ
}

func rssBytes() int64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.Sys)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "VmRSS:") {
			f := strings.Fields(l)
			kb, _ := strconv.ParseInt(f[1], 10, 64)
			return kb << 10
		}
	}
	return 0
}

func (s *Server) Stats() map[string]any {
	st := &s.st
	vols := map[string]any{}
	upsUp, upsTotal := 0, 0
	s.mu.Lock()
	for n, v := range s.vols {
		el, by, subs, head := v.ring.stats()
		var lags []int64
		s.gconns.Range(func(k, _ any) bool {
			if g := k.(*gconn); g.v == v && g.sub {
				lags = append(lags, g.lag.Load())
			}
			return true
		})
		sort.Slice(lags, func(i, j int) bool { return lags[i] < lags[j] })
		var p99, mx int64
		if len(lags) > 0 {
			p99, mx = lags[len(lags)*99/100], lags[len(lags)-1]
		}
		var ups []map[string]any
		for _, u := range v.ups {
			up := u.isUp()
			upsTotal++
			if up {
				upsUp++
			}
			u.wmu.Lock()
			addr := u.addr
			u.wmu.Unlock()
			ups = append(ups, map[string]any{"up": up, "metad": addr, "inflight": u.inflightN()})
		}
		v.smu.Lock()
		ns := len(v.sessions)
		v.smu.Unlock()
		vols[n] = map[string]any{"ring_elems": el, "ring_bytes": by, "subscribers": subs, "head": head,
			"guest_lag_p99_bytes": p99, "guest_lag_max_bytes": mx, "upstreams": ups, "sessions": ns}
	}
	s.mu.Unlock()
	st.rmu.Lock()
	rates := map[string]float64{"events_in_per_s": st.rateEvIn, "events_out_per_s": st.rateEvOut,
		"reqs_per_s": st.rateReqs, "frames_out_per_s": st.rateFrameOut, "cpu_pct": st.cpuPct}
	st.rmu.Unlock()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return map[string]any{
		"id": s.cfg.ID, "guests": st.guests.Load(), "sessions": st.sessions.Load(), "mounts_total": st.mounts.Load(),
		"upstreams_up": upsUp, "upstreams": upsTotal, "volumes": vols, "rates": rates,
		"reqs": st.reqs.Load(), "resps": st.resps.Load(), "resent": st.resent.Load(), "recalls": st.recalls.Load(),
		"up_connects": st.upConnects.Load(), "up_lost": st.upLost.Load(), "fwd_inflight_max": st.fwdQ.v.Load(),
		"events_in": st.eventsIn.Load(), "frames_in": st.framesIn.Load(), "events_out": st.eventsOut.Load(), "frames_out": st.framesOut.Load(),
		"resyncs_out": st.resyncsOut.Load(), "catchups": st.catchups.Load(), "catchup_fails": st.catchupFails.Load(),
		"passthrough": st.passthrough.Load(),
		"cache": map[string]any{"hits": st.cacheHits.Load(), "misses": st.cacheMisses.Load(), "coalesced": st.cacheCoalesced.Load(),
			"evictions": st.cacheEvict.Load(), "served_bytes": st.cacheServedBytes.Load(), "upstream_fetch_bytes": st.upFetchBytes.Load(),
			"puts": st.chunkPuts.Load(), "store": s.chunks.stats()},
		"filter": map[string]any{"events_filtered": st.eventsFiltered.Load(), "heartbeats": st.heartbeats.Load(),
			"late_events": st.lateEvents.Load(), "late_nops": st.lateNops.Load(), "interest_adds": st.interestAdds.Load(),
			"overflows": st.interestOverflows.Load(), "relay_cost": st.relayUs.pcts(), "interest_entries": s.interestEntries()},
		"fanout_delay": st.fanUs.pcts(), "hello": st.helloUs.pcts(),
		"rss_bytes": rssBytes(), "heap_bytes": m.HeapAlloc, "goroutines": runtime.NumGoroutine(),
	}
}

func (s *Server) interestEntries() int {
	n := 0
	s.mu.Lock()
	vs := make([]*vol, 0, len(s.vols))
	for _, v := range s.vols {
		vs = append(vs, v)
	}
	s.mu.Unlock()
	for _, v := range vs {
		v.ring.mu.Lock()
		for g := range v.ring.subs {
			n += len(g.interest)
		}
		v.ring.mu.Unlock()
	}
	return n
}
