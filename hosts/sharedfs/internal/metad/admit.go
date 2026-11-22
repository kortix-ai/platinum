package metad

import (
	"fmt"
	"sync"
)

// MaxWritersPerVolume caps the writing mounts of one volume that one metad
// process serves at once. A writing mount is a subscribed, live (not
// time-travel, not catch-up) session; each host runs one client per volume,
// so in practice this counts hosts. Past the cap the hello is refused with
// a clear error at once, never queued.
//
// The control plane enforces the same number across the fleet when it
// admits a sandbox's mount (it sees every attachment); this guard is the
// per-process backstop.
//
// TODO(sharedfs): a fleet-wide count in the KV (writer rows with an
// expiry) so the cap holds across metad processes without the control
// plane; mux (hostd) sessions are not counted yet.
var MaxWritersPerVolume = 100

type writerAdmit struct {
	mu   sync.Mutex
	vols map[string]map[string]int // volume -> client id -> live conns
}

func (w *writerAdmit) admit(vol, client string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.vols == nil {
		w.vols = map[string]map[string]int{}
	}
	m := w.vols[vol]
	if m == nil {
		m = map[string]int{}
		w.vols[vol] = m
	}
	if m[client] == 0 && len(m) >= MaxWritersPerVolume {
		return fmt.Errorf("volume %q has %d writing mounts on this metad (the cap): refused", vol, len(m))
	}
	m[client]++
	return nil
}

func (w *writerAdmit) release(vol, client string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	m := w.vols[vol]
	if m == nil {
		return
	}
	if m[client]--; m[client] <= 0 {
		delete(m, client)
	}
	if len(m) == 0 {
		delete(w.vols, vol)
	}
}

// Writers is the number of writing mounts of vol this process serves.
func (s *Server) Writers(vol string) int {
	s.writers.mu.Lock()
	defer s.writers.mu.Unlock()
	return len(s.writers.vols[vol])
}
