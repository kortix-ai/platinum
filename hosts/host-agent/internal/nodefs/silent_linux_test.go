package nodefs

import (
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// quickly makes the host give up on a silent guest within a second.
func quickly(t *testing.T) {
	again, limit := askAgain, dropLimit
	askAgain, dropLimit = 5*time.Millisecond, 300*time.Millisecond
	t.Cleanup(func() { askAgain, dropLimit = again, limit })
}

// A guest that is there but never says its pages are gone does not get the
// lock, and does not keep it from others. What it did under other locks of that
// handle must not go on: the handle is stale from then on.
func TestASilentGuestGetsNoLock(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	quickly(t)
	l := newSharedFile(t, Config{})
	release := l.holdRead(t, l.fd2)
	defer release()
	l.write(t, 'B')
	conn := l.g.sess.ch.attachedGen.Load()
	select {
	case err := <-l.lock():
		if err != unix.ESTALE {
			t.Fatalf("lock: %v, want ESTALE", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("no answer after 20 s")
	}
	if err := unix.FcntlFlock(uintptr(l.host), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1}); err != nil {
		t.Errorf("the lock is not free for another writer: %v", err)
	}
	waitFor(t, "a new connection", 5*time.Second, func() bool {
		now := l.g.sess.ch.attachedGen.Load()
		return now != 0 && now != conn
	})
	release()
	if _, err := unix.Pwrite(l.fd, []byte("C"), page8); err != unix.ESTALE {
		t.Errorf("a write through the handle: %v, want ESTALE", err)
	}
}

// The same for a guest that comes back again and again: its time does not start
// anew with each connection.
func TestAGuestThatOnlyReconnectsGetsNoLock(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	quickly(t)
	l := newSharedFile(t, Config{})
	release := l.holdRead(t, l.fd2)
	defer release()
	l.write(t, 'B')
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
				l.g.link.kill(false)
			}
		}
	}()
	select {
	case err := <-l.lock():
		if err != unix.ESTALE {
			t.Fatalf("lock: %v, want ESTALE", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("no answer after 20 s")
	}
}

// The relay drops notifications past the end of its queue. The host counts them
// and sends the one that matters again. (Those in the queue are for another
// file: they do nothing for the pages of this one.)
func TestLockGrantFindsTheRelaysQueueFull(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	if err := os.WriteFile(filepath.Join(filepath.Dir(l.p), "g"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	other := mustOpen(t, l.g.path("g"), unix.O_RDWR)
	defer unix.Close(other)
	release := l.holdRead(t, other)
	defer release()
	s := l.g.sess
	n := s.known("g")
	if n == nil {
		t.Fatal("no node")
	}
	for range 1500 {
		s.dropNote(n)
	}
	l.write(t, 'B')
	c := l.lock()
	time.Sleep(100 * time.Millisecond)
	release()
	granted(t, c)
	l.reads(t, 'B')
}

// Whatever is sent, asked, answered and lost: one question at most is open on a
// connection, it is asked again only when it had its time, what counts as
// arrived was handed to the guest's kernel, and nobody waits for ever.
func TestNoteBook(t *testing.T) {
	type msg struct {
		n uint64 // a notification
		q uint64 // or a question about the first so many
	}
	const room = 1024 // of the relay
	for seed := range uint64(300) {
		rnd := rand.New(rand.NewPCG(seed, 1))
		var b noteBook
		now, conn, conns := time.Unix(0, 0), uint64(1), uint64(1)
		var queue []msg            // at the relay, in order
		there := map[uint64]bool{} // what the guest's kernel has done
		var waiting []sentNote
		var askedAt time.Time
		send := func(m msg) {
			if conn != 0 && len(queue) < room {
				queue = append(queue, m)
			}
		}
		step := func(k int) {
			switch {
			case k < 4: // some are sent, one is waited for
				n := sentNote{conn: conn, done: b.done}
				for range []int{1, 1, 3, 700}[rnd.IntN(4)] {
					b.sent++
					send(msg{n: b.sent})
				}
				n.n = b.sent
				waiting = append(waiting, n)
			case k < 6:
				open := b.asked != 0 && b.conn == conn
				if q := b.ask(conn, now); q != 0 {
					if open && now.Before(askedAt.Add(askAgain)) {
						t.Fatalf("seed %d: asked twice within %v", seed, now.Sub(askedAt))
					}
					askedAt = now
					send(msg{q: q})
				}
			case k < 9: // the guest's kernel gets on
				for range min(len(queue), 1+rnd.IntN(900)) {
					m := queue[0]
					queue = queue[1:]
					if m.q == 0 {
						there[m.n] = true
					} else {
						b.answered(m.q)
					}
				}
			case k < 10: // cut: what is under way is lost; the relay keeps what it has
				queue = queue[:rnd.IntN(len(queue)+1)]
				conn = 0
			case k < 12:
				if conn == 0 {
					conns++
					conn = conns
				}
			default:
				now = now.Add(time.Duration(rnd.IntN(3000)) * time.Millisecond)
			}
			still := waiting[:0]
			for _, n := range waiting {
				switch arrived, lost := b.arrived(n, conn); {
				case arrived && !there[n.n]:
					t.Fatalf("seed %d: notification %d counts as done", seed, n.n)
				case !arrived && !lost:
					still = append(still, n)
				}
			}
			waiting = still
		}
		for range 300 {
			step(rnd.IntN(14))
		}
		for i := 0; len(waiting) > 0; i++ { // from here on nothing is cut
			if i == 200 {
				t.Fatalf("seed %d: %d wait for ever", seed, len(waiting))
			}
			for _, k := range []int{11, 4, 6, 13} {
				step(k)
			}
		}
	}
}
