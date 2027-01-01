package s3

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

// Dual-stack dialing for object-storage endpoints.
//
// Go's net.Dialer waits 300 ms before it tries the second address family, and
// when the IPv6 path to the provider black-holes (SYNs never answered) the
// attempt only fails after one to three seconds. Every new connection to such
// an endpoint then pays at least the fallback delay. The dialer here races the
// families itself with a short head start, and remembers per host that IPv6
// lost so later dials lead with IPv4. IPv6 stays the preferred family when it
// works, and a host with only one family is dialed exactly as before.

const (
	dialFallbackDelay = 50 * time.Millisecond
	dialV6BadTTL      = 5 * time.Minute
	dialTimeout       = 30 * time.Second
)

type stackDialer struct {
	lookup func(ctx context.Context, host string) ([]net.IP, error)
	dial   func(ctx context.Context, network, addr string) (net.Conn, error)
	delay  time.Duration

	mu    sync.Mutex
	v6bad map[string]time.Time // host -> when IPv6 last lost the race
}

func newStackDialer() *stackDialer {
	d := &net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}
	return &stackDialer{
		lookup: func(ctx context.Context, host string) ([]net.IP, error) {
			return net.DefaultResolver.LookupIP(ctx, "ip", host)
		},
		dial:  d.DialContext,
		delay: dialFallbackDelay,
		v6bad: map[string]time.Time{},
	}
}

// DialContext is the DialContext for every S3 transport on this host.
func DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return sharedDialer.DialContext(ctx, network, addr)
}

var sharedDialer = newStackDialer()

func (s *stackDialer) isV6Bad(host string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.v6bad[host]
	if ok && time.Since(t) > dialV6BadTTL {
		delete(s.v6bad, host)
		return false
	}
	return ok
}

func (s *stackDialer) setV6Bad(host string, bad bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if bad {
		s.v6bad[host] = time.Now()
	} else {
		delete(s.v6bad, host)
	}
}

func (s *stackDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return s.dial(ctx, network, addr)
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) != nil {
		return s.dial(ctx, network, addr)
	}
	ips, err := s.lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	var v4, v6 []net.IP
	for _, ip := range ips {
		if ip.To4() != nil {
			if network != "tcp6" {
				v4 = append(v4, ip)
			}
		} else if network != "tcp4" {
			v6 = append(v6, ip)
		}
	}
	switch {
	case len(v4) == 0 && len(v6) == 0:
		return nil, &net.DNSError{Err: "no suitable address found", Name: host, IsNotFound: true}
	case len(v6) == 0:
		return s.dialFamily(ctx, v4, port)
	case len(v4) == 0:
		return s.dialFamily(ctx, v6, port)
	}

	primary, secondary := v6, v4
	wasBad := s.isV6Bad(host)
	if wasBad {
		primary, secondary = v4, v6
	}
	conn, err := s.race(ctx, primary, secondary, port)
	if err != nil {
		return nil, err
	}
	// A v4 win means IPv6 lost; mark it once and let the mark expire, so a
	// recovered path is probed again after the TTL. A v6 win clears the mark.
	if ta, ok := conn.RemoteAddr().(*net.TCPAddr); ok && ta.IP.To4() != nil {
		if !wasBad {
			s.setV6Bad(host, true)
		}
	} else {
		s.setV6Bad(host, false)
	}
	return conn, nil
}

// dialFamily tries one family's addresses in order.
func (s *stackDialer) dialFamily(ctx context.Context, ips []net.IP, port string) (net.Conn, error) {
	var lastErr error
	for _, ip := range ips {
		c, err := s.dial(ctx, "tcp", net.JoinHostPort(ip.String(), port))
		if err == nil {
			return c, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			break
		}
	}
	return nil, lastErr
}

type raceResult struct {
	conn net.Conn
	err  error
}

// race starts the primary family now and the secondary after the delay (or as
// soon as the primary fails), returning the first connection and closing the
// loser.
func (s *stackDialer) race(ctx context.Context, primary, secondary []net.IP, port string) (net.Conn, error) {
	rctx, cancel := context.WithCancel(ctx)
	defer cancel()
	res := make(chan raceResult, 2)
	start := func(ips []net.IP) {
		go func() {
			c, err := s.dialFamily(rctx, ips, port)
			res <- raceResult{c, err}
		}()
	}
	start(primary)
	timer := time.NewTimer(s.delay)
	defer timer.Stop()
	pending, secondStarted := 1, false
	startSecond := func() {
		if !secondStarted {
			secondStarted = true
			pending++
			start(secondary)
		}
	}
	var errs []error
	for pending > 0 {
		select {
		case <-timer.C:
			startSecond()
		case r := <-res:
			pending--
			if r.err == nil {
				cancel()
				go func(left int) { // reap the loser so it never leaks a socket
					for i := 0; i < left; i++ {
						if x := <-res; x.conn != nil {
							x.conn.Close()
						}
					}
				}(pending)
				return r.conn, nil
			}
			errs = append(errs, r.err)
			startSecond()
		}
	}
	return nil, errors.Join(errs...)
}
