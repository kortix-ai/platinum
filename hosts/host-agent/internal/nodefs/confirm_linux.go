package nodefs

import (
	"sync/atomic"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
)

// Confirmed page drops.
//
// A notification that drops a guest's cached pages has no answer, so the host
// did not know when they were gone. For a granted lock that matters: the
// reply that lets the guest go on must not come before. The guest's relay
// holds a lock reply until the notifications sent ahead of it are in its
// kernel, but that is not enough:
//
//   - it gives up after 500 ms, for a notification may be waiting for a page
//     whose READ is answered behind that very reply;
//   - a notification is lost with its connection, while the reply is kept and
//     sent again on the next one;
//   - a relay whose queue is full drops one.
//
// So the host asks the guest's kernel. FUSE_NOTIFY_RETRIEVE is a notification
// it does answer, and the relay hands notifications to the kernel one at a
// time, in order: once the answer to one is here, those sent before it have
// done their work. The host holds the lock reply until then, and answers the
// READs they may wait for meanwhile. It is up to the host alone: every relay
// passes the kernel's answer on like any request.

// A question can be lost as any notification, so it is asked again: first after
// askAgain, then after twice as long each time. After askLast the connection is
// cut. A guest that is paused or stuck does not come back, and its locks go as
// its session turns dormant (Config.Linger).
var askAgain, askLast = time.Second, 16 * time.Second

const (
	// relayRoom is how many notifications surely find room in the relay's
	// queue, which drops one past its 1024: half, the questions beside them.
	relayRoom = 512
	// maxSilent is how many connections in a row a guest may leave without
	// an answer: about 4 minutes, if it comes back at once each time.
	maxSilent = 8
	// pastEnd is where no file has a page to send back with the answer.
	pastEnd = 1 << 62
)

// dropPages drops the guest's cached pages of the files ns and returns once
// they are gone, or false if the guest does not say so.
func (s *Session) dropPages(ns ...*fs.Inode) bool {
	for {
		conn, before := s.ch.attachedGen.Load(), s.notesDone.Load()
		for _, n := range ns {
			s.dropNote(n)
		}
		sent := s.notes.Load()
		if !s.notesIn(ns[0]) {
			return false
		}
		if conn != 0 && conn == s.ch.attachedGen.Load() && sent-before <= relayRoom {
			return true // none was lost with its connection, or for want of room
		}
	}
}

// dropNote sends one notification that drops the guest's cached pages of n.
func (s *Session) dropNote(n *fs.Inode) {
	s.note(func() { n.NotifyContent(0, 0) })
}

// note sends a notification that drops something the guest caches, and only
// then counts it: whoever asks for the count (notesIn) asks behind it.
func (s *Session) note(send func()) {
	s.noting.Add(1)
	send()
	s.notes.Add(1)
	s.noting.Add(-1)
}

// notesIn returns true once every notification counted so far (Session.notes)
// is in the guest's kernel, or false if the session ended or the guest stayed
// silent (maxSilent). n is any file the guest has open.
func (s *Session) notesIn(n *fs.Inode) bool {
	want := s.notes.Load()
	if s.notesDone.Load() >= want {
		return true
	}
	answer := make(chan struct{}, 1)
	for wait := askAgain; ; wait *= 2 {
		next, conn := s.ch.nextConn()
		go func() {
			var b [1]byte
			n.ReadCache(pastEnd, b[:]) // returns at the answer, or as the session ends
			select {
			case answer <- struct{}{}:
			default:
			}
		}()
		t := time.NewTimer(wait)
		select {
		case <-answer:
			t.Stop()
			raise(&s.notesDone, want)
			s.silent.Store(0)
			return true
		case <-s.teardown:
			t.Stop()
			return false
		case <-next:
			t.Stop()
			wait = askAgain / 2
		case <-t.C:
			if wait >= askLast && conn != 0 && s.silentConn.Swap(conn) != conn {
				s.opts.Logger.Printf("nodefs: session %x: the guest does not answer: connection cut", s.id)
				s.silent.Add(1)
				s.Disconnect()
			}
			if s.silent.Load() >= maxSilent {
				return false
			}
		}
	}
}

// emitLock sends the answer to a lock request (an unlock too) once no
// notification that drops something is on its way. The guest's relay holds such
// an answer until the notifications sent before it are in its kernel, and with
// it every answer behind it, for up to 500 ms: one of the notifications may wait
// for a page whose READ is answered there. Here nothing else waits. If new
// ones keep coming the answer goes out beside them, as any other.
func (s *Session) emitLock(msg []byte) {
	// Asked while nothing can be sent: one that is not counted by now goes out
	// behind this answer.
	quiet := func() bool { return s.noting.Load() == 0 && s.notesDone.Load() >= s.notes.Load() }
	if s.emitIf(msg, quiet) {
		return
	}
	go func() {
		for range 8 {
			if !s.notesIn(s.root.EmbeddedInode()) {
				break
			}
			if s.emitIf(msg, quiet) {
				return
			}
			time.Sleep(100 * time.Microsecond) // one is being sent
		}
		s.emit(msg)
	}()
}

func raise(a *atomic.Uint64, to uint64) {
	for {
		at := a.Load()
		if at >= to || a.CompareAndSwap(at, to) {
			return
		}
	}
}
