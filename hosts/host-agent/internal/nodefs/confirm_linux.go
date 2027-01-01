package nodefs

import (
	"encoding/binary"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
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
//
// One question is open per session, whoever waits for its answer. It can be
// lost as any notification, so it is asked again: on the next connection, or
// after askAgain, then after twice as long each time.

var (
	askAgain = time.Second
	// dropLimit is how long a guest has to drop its pages for a lock it was
	// granted, away or not. Then it does not get the lock: others wait for it.
	dropLimit = time.Minute
)

// relayRoom is how many notifications surely find room in the relay's queue,
// which drops one past its 1024: half, the questions beside them.
const relayRoom = 512

// noteBook counts the notifications of a session that drop something its guest
// caches. It decides, and knows neither locks nor time.
type noteBook struct {
	sent uint64 // how many were sent
	done uint64 // the first so many have done their work, or are lost

	asked uint64 // the open question is about the first so many; 0 = none is open
	conn  uint64 // the connection it was asked on
	again time.Time
	wait  time.Duration
}

// sentNote is one of them, or the last of several sent together.
type sentNote struct {
	conn uint64 // the connection just before it was sent, 0 if there was none
	done uint64 // noteBook.done then
	n    uint64 // its number
}

// arrived says that n has done its work, lost that it may not have and never
// will: it was on another connection than conn, the present one, or there may
// have been no room for it. Neither: nobody knows yet.
func (b *noteBook) arrived(n sentNote, conn uint64) (arrived, lost bool) {
	if n.conn == 0 || n.conn != conn {
		return false, true
	}
	if b.done < n.n {
		return false, false
	}
	room := n.n-n.done <= relayRoom
	return room, !room
}

// ask returns the question to send on conn now: it is about the first so many
// notifications. 0: none, for one is open there or there is nothing to ask.
func (b *noteBook) ask(conn uint64, now time.Time) uint64 {
	switch {
	case conn == 0 || b.done >= b.sent:
		return 0
	case b.asked == 0 || b.conn != conn:
		b.wait = askAgain
	case now.Before(b.again):
		return 0
	default:
		b.wait *= 2
	}
	b.asked, b.conn, b.again = b.sent, conn, now.Add(b.wait)
	return b.asked
}

// answered: the guest's kernel has answered question q.
func (b *noteBook) answered(q uint64) {
	if q > b.sent {
		return // never asked
	}
	b.done = max(b.done, q)
	if q >= b.asked {
		b.asked = 0
	}
}

// notes is a session's noteBook and those who wait for an answer.
type notes struct {
	mu      sync.Mutex
	book    noteBook
	changed chan struct{} // closed at the next answer or connection
}

// next is closed when the book changes, or the connection does. mu is held.
func (c *notes) next() <-chan struct{} {
	if c.changed == nil {
		c.changed = make(chan struct{})
	}
	return c.changed
}

// change rouses who waits on next. mu is held.
func (c *notes) change() {
	if c.changed != nil {
		close(c.changed)
		c.changed = nil
	}
}

// connected: the guest has a new connection.
func (c *notes) connected() {
	c.mu.Lock()
	c.change()
	c.mu.Unlock()
}

func (c *notes) answered(q uint64) {
	c.mu.Lock()
	c.book.answered(q)
	c.change()
	c.mu.Unlock()
}

// note sends notifications that drop something the guest caches, one with each
// of send, and only then counts them: a question covers what is counted. One that
// does not get out is lost, as if there were no connection.
func (s *Session) note(send ...func() syscall.Errno) sentNote {
	c := &s.notes
	c.mu.Lock()
	n := sentNote{conn: s.ch.attachedGen.Load(), done: c.book.done}
	c.mu.Unlock()
	for _, f := range send {
		if f() != 0 {
			n.conn = 0
		}
	}
	c.mu.Lock()
	c.book.sent += uint64(len(send))
	n.n = c.book.sent
	c.mu.Unlock()
	return n
}

// testDropFails: so many of the next page drops do not get out (tests).
var testDropFails atomic.Int32

func contentNote(n *fs.Inode) func() syscall.Errno {
	return func() syscall.Errno {
		if testDropFails.Load() > 0 && testDropFails.Add(-1) >= 0 {
			return syscall.EIO
		}
		return n.NotifyContent(0, 0)
	}
}

// dropNote sends one that drops the guest's cached pages of n.
func (s *Session) dropNote(n *fs.Inode) sentNote { return s.note(contentNote(n)) }

// dropPages drops the guest's cached pages of the files ns and returns once
// they are gone, or false if the guest does not say so until by.
func (s *Session) dropPages(by time.Time, ns ...*fs.Inode) bool {
	drops := make([]func() syscall.Errno, len(ns))
	for i, n := range ns {
		drops[i] = contentNote(n)
	}
	for {
		arrived, lost := s.settled(s.note(drops...), by)
		if arrived || !lost {
			return arrived
		}
		if !s.sleep(nil, time.Now().Add(10*time.Millisecond)) || !s.back(by) || !time.Now().Before(by) {
			return false
		}
	}
}

// settled waits until it is known whether n has arrived or is lost. Neither: it
// is not known until by, or the session ended.
func (s *Session) settled(n sentNote, by time.Time) (arrived, lost bool) {
	c := &s.notes
	for {
		c.mu.Lock()
		next, conn, now := c.next(), s.ch.attachedGen.Load(), time.Now()
		arrived, lost = c.book.arrived(n, conn)
		if arrived || lost || !now.Before(by) {
			c.mu.Unlock()
			return arrived, lost
		}
		if q := c.book.ask(conn, now); q != 0 {
			s.ch.question(q)
		}
		until := by
		if c.book.asked != 0 && c.book.again.Before(by) {
			until = c.book.again
		}
		c.mu.Unlock()
		if !s.sleep(next, until) {
			return false, false
		}
	}
}

// back waits until the guest is connected. false: not until by, or the session
// ended.
func (s *Session) back(by time.Time) bool {
	c := &s.notes
	for {
		c.mu.Lock()
		next := c.next()
		c.mu.Unlock()
		if s.Attached() {
			return true
		}
		if !time.Now().Before(by) || !s.sleep(next, by) {
			return false
		}
	}
}

// sleep waits for next or until. false: the session ended.
func (s *Session) sleep(next <-chan struct{}, until time.Time) bool {
	t := time.NewTimer(time.Until(until))
	defer t.Stop()
	select {
	case <-s.teardown:
		return false
	case <-next:
	case <-t.C:
	}
	return true
}

// question sends the guest's kernel question q, behind every notification
// already sent: it goes through go-fuse's end of the pair as they do. Not sent
// for want of room there, it is lost as one that the relay drops.
func (c *channel) question(q uint64) {
	const retrieve, rootNode = 5, 1 // FUSE_NOTIFY_RETRIEVE; every guest has the root
	b := make([]byte, nodefswire.FuseOutHeaderLen+32)
	binary.LittleEndian.PutUint32(b[0:], uint32(len(b)))
	binary.LittleEndian.PutUint32(b[4:], retrieve)
	out := b[nodefswire.FuseOutHeaderLen:] // fuse_notify_retrieve_out: no byte of it is asked for
	binary.LittleEndian.PutUint64(out[0:], q)
	binary.LittleEndian.PutUint64(out[8:], rootNode)
	c.askMu.Lock()
	defer c.askMu.Unlock()
	if c.askFd >= 0 {
		unix.Send(c.askFd, b, unix.MSG_DONTWAIT|unix.MSG_NOSIGNAL)
	}
}

// noQuestions closes askFd: go-fuse is gone.
func (c *channel) noQuestions() {
	c.askMu.Lock()
	defer c.askMu.Unlock()
	if c.askFd >= 0 {
		unix.Close(c.askFd)
	}
	c.askFd = -1
}
