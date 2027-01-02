package client2

import (
	"encoding/binary"
	"fmt"
	"math/rand"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
)

// Programs on two mounts add to numbers in one file, each number under a lock
// of its own, while now one and now the other mount is cut off, for less than
// a lock lease or for more. An addition whose unlock went through is there in
// the end, whatever happened, and nothing is that nobody added.
//
// SFS_CUTS_SECS: how long each case runs (6), SFS_CUTS_SEED: its random numbers.
func TestAdditionsUnderLocksThroughCuts(t *testing.T) {
	secs, seed := 6, time.Now().UnixNano()
	if s := os.Getenv("SFS_CUTS_SECS"); s != "" {
		secs, _ = strconv.Atoi(s)
	}
	if s := os.Getenv("SFS_CUTS_SEED"); s != "" {
		seed, _ = strconv.ParseInt(s, 10, 64)
	}
	for _, size := range []int{4096, 300 << 10} {
		for _, leases := range []bool{false, true} {
			t.Run(fmt.Sprintf("%d bytes, leases %v", size, leases), func(t *testing.T) {
				cutsRun(t, size, leases, time.Duration(secs)*time.Second, seed)
			})
		}
	}
}

func cutsRun(t *testing.T, size int, leases bool, d time.Duration, seed int64) {
	const ttl, numbers, programs = time.Second, 4, 2 // on each mount
	e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL, c.Cool = ttl, 50*time.Millisecond })
	look, _ := e.host("look", false)
	dir := sharedMkdir(t, look, 1, "d")
	ino, errno := look.LibCreateFile(dir, "n", make([]byte, size))
	if errno != 0 || look.flushFor(ino) != 0 {
		t.Fatal(errno)
	}
	var c [2]*Client
	var px [2]*netfault.Proxy
	for i := range c {
		var err error
		if px[i], err = netfault.Listen("127.0.0.1:0", e.ops); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(px[i].Close)
		if c[i], err = New(Config{Metad: px[i].Addr(), HTTP: e.hl, Vol: "lockhost", Cache: t.TempDir(), ID: fmt.Sprint("host", i), Mountpoint: "/x",
			NoLeases: !leases, ReqTimeout: 1500 * time.Millisecond}); err != nil {
			t.Fatal(err)
		}
		if err := c[i].Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c[i].Close)
	}
	var mu sync.Mutex
	var made, unsure [numbers]uint64
	refused := 0
	at := func(k int) int64 { return int64(k) * int64(size-8) / (numbers - 1) &^ 7 }
	lock := func(typ uint32, k int) *fuse.FileLock {
		return &fuse.FileLock{Typ: typ, Start: 1<<40 + uint64(k), End: 1<<40 + uint64(k)}
	}
	end := time.Now().Add(d)
	var wg sync.WaitGroup
	for i := range c {
		for p := range programs {
			wg.Go(func() {
				r := rand.New(rand.NewSource(seed + int64(10*i+p)))
				owner := uint64(1 + p)
				for time.Now().Before(end) {
					fd, err := c[i].file(ino)
					if err != nil {
						continue
					}
					fd.mu.Lock()
					fd.addOpen()
					fd.writers++
					fd.mu.Unlock()
					h := &handle{n: &node{c: c[i], ino: ino}, fd: fd, write: true}
					for time.Now().Before(end) {
						k := r.Intn(numbers)
						var b [8]byte
						if h.Setlkw(bg, owner, lock(fWrlck, k), 0) != 0 {
							break
						}
						if n, err := fd.read(b[:], at(k)); err != nil || n != 8 {
							break
						}
						x := binary.LittleEndian.Uint64(b[:])
						if r.Intn(8) == 0 {
							time.Sleep(time.Duration(r.Intn(60)) * time.Millisecond)
						}
						binary.LittleEndian.PutUint64(b[:], x+1)
						_, errno := h.Write(bg, b[:], at(k))
						if errno == 0 {
							errno = h.Setlk(bg, owner, lock(fUnlck, k), 0)
						}
						mu.Lock()
						if errno == 0 {
							made[k]++
						} else {
							unsure[k]++
						}
						mu.Unlock()
						if errno != 0 {
							break
						}
					}
					closeH(h, owner)
					time.Sleep(10 * time.Millisecond)
				}
			})
		}
	}
	r, cuts := rand.New(rand.NewSource(seed)), 0
	for time.Now().Before(end) {
		i := r.Intn(2)
		time.Sleep(time.Duration(100+r.Intn(500)) * time.Millisecond)
		if leases {
			c[i].requestLease(dir, "test")
		}
		crash(px[i], r.Intn(2) == 0)
		time.Sleep(time.Duration(r.Int63n(int64(3 * ttl))))
		px[i].Heal()
		cuts++
	}
	wg.Wait()
	for i := range c {
		refused += len(c[i].Losses())
		fd, err := c[i].file(ino)
		if err != nil {
			t.Fatal(err)
		}
		for try := 0; fd.publish() != 0 && try < 20; try++ {
			time.Sleep(100 * time.Millisecond)
		}
		c[i].flushFor(ino)
	}
	h := openH(t, look, ino)
	if errno := h.Setlkw(bg, 1, lock(fRdlck, 0), 0); errno != 0 { // reads what is there now
		t.Fatal(errno)
	}
	var all, sure uint64
	for k := range numbers {
		var b [8]byte
		if _, err := h.fd.read(b[:], at(k)); err != nil {
			t.Fatal(err)
		}
		x := binary.LittleEndian.Uint64(b[:])
		all, sure = all+x, sure+made[k]
		if x < made[k] || x > made[k]+unsure[k] {
			t.Errorf("number %d is %d: %d additions went through, %d may have", k, x, made[k], unsure[k])
		}
	}
	t.Logf("seed %d: %d cuts, %d additions went through, %d are there, %d reports of dropped bytes", seed, cuts, sure, all, refused)
}
