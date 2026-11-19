package acked

// "acked" mode: the durability contract of the real client (client2/lease.go)
// under partitions longer than the lease TTL, client kills and conflicting
// writers. Each holder is a child process running client2 as a library (the
// same code paths as the FUSE handlers) through a partitionable proxy. It
// works in its own subtree /<id>/s<k> (a fresh leased subdir every so often)
// and logs every op twice, append-only: an intent before the call and the
// result after it. Faults (from the parent): cut a holder's proxy for 1.5-3
// TTLs, optionally with a conflicting create from another client inside the
// holder's current dir once its lease has expired; SIGKILL a holder and
// restart it on the same cache dir (journal replay).
//
// The check (CheckAcked), per holder, against the final tree read from metad:
//   - acknowledged = the result line says errno 0. An op whose outcome is
//     unknown (killed between intent and result, or ETIMEDOUT in shared
//     mode) is resolved by the holder from metad afterwards and logged.
//   - every acknowledged op must be in the final state, unless it is in the
//     holder's loss report (client2 OnLoss, logged). A missing acknowledged
//     op that was not reported = UNREPORTED LOSS (anomaly). A reported-lost
//     op that is in the final state = anomaly.
//   - an op acknowledged as durable (an fsync of its dir that started after
//     it returned 0) must never be reported lost (anomaly).
//   - a loss is allowed only where the contract names it: the lease was
//     broken by another client's change, so a conflicting write into that
//     dir must have happened before the loss was detected (else anomaly).

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// aline is one line of a holder's log.
type aline struct {
	Seq    uint64            `json:"seq,omitempty"`
	Ph     string            `json:"ph"` // intent | result | resolve | dir | lost | fsync | start | done | pwrite | read
	Kind   string            `json:"k,omitempty"`
	Dir    uint64            `json:"dir,omitempty"`
	Name   string            `json:"n,omitempty"`
	Name2  string            `json:"n2,omitempty"`
	Ino    uint64            `json:"ino,omitempty"`
	Data   string            `json:"data,omitempty"`
	Errno  int               `json:"e,omitempty"`
	T      int64             `json:"t"`
	Upto   uint64            `json:"upto,omitempty"` // fsync: covers results with seq ≤ upto in Dir
	Lost   []client2.LostOp  `json:"lost,omitempty"`
	Apply  *bool             `json:"apply,omitempty"` // resolve
	Stats  map[string]any    `json:"stats,omitempty"`
	Files  map[string]string `json:"files,omitempty"` // dir: model handover not needed; unused
	Pid    int               `json:"pid,omitempty"`
	Inv    int64             `json:"inv,omitempty"` // read: invoke time (T = completion)
	Reason string            `json:"why,omitempty"`
}

type alog struct {
	mu sync.Mutex
	f  *os.File
}

func (l *alog) put(a aline) {
	if a.T == 0 {
		a.T = time.Now().UnixNano()
	}
	b, _ := json.Marshal(a)
	l.mu.Lock()
	l.f.Write(append(b, '\n')) // write(2) per line: survives SIGKILL of this process
	l.mu.Unlock()
}

func readALog(path string) ([]aline, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []aline
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 64<<20)
	for sc.Scan() {
		var a aline
		if json.Unmarshal(sc.Bytes(), &a) == nil {
			out = append(out, a)
		}
	}
	return out, sc.Err()
}

// ---------------- child ----------------

type childFile struct {
	ino  uint64
	data string
}

// AckedChild is the holder process: sfs check-acked-child ...
func AckedChild(metad, http, vol, id, cache, logPath string, seed int64, reqTimeout time.Duration, replayOnly bool, opRate int) error {
	lf, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	lg := &alog{f: lf}
	prev, _ := readALog(logPath)
	var seq uint64
	pending := map[uint64]aline{} // intents without a result (previous run)
	for _, a := range prev {
		if a.Seq > seq {
			seq = a.Seq
		}
		switch a.Ph {
		case "intent":
			pending[a.Seq] = a
		case "result":
			// a failed op may still have taken effect (ETIMEDOUT in shared
			// mode, or acked locally before its close failed): it stays
			// pending until a resolve line says what metad has
			if a.Errno == 0 || a.Kind == "fsync" || a.Kind == "mkdir" {
				delete(pending, a.Seq)
			}
		case "resolve":
			delete(pending, a.Seq)
		}
	}
	lg.put(aline{Ph: "start", Pid: os.Getpid()})
	cfg := client2.Config{Metad: metad, HTTP: http, Vol: vol, Cache: cache, ID: id, Mountpoint: "/" + id,
		ReqTimeout: reqTimeout, OnLoss: func(ls []client2.LostOp) { lg.put(aline{Ph: "lost", Lost: ls}) }}
	c, err := client2.New(cfg)
	if err != nil {
		return err
	}
	for {
		if err = c.Start(); err == nil { // replays the previous run's journal first
			break
		}
		time.Sleep(time.Second)
	}
	// resolve what the previous run left open, from metad, unless a journal
	// of the previous run is still waiting (its replay timed out: it is
	// replayed on a later start, so those ops may still take effect)
	if js, _ := filepath.Glob(filepath.Join(cache, "journal-"+vol+"-*.jsonl")); len(js) == 0 {
		for _, a := range pending {
			resolve(c, lg, a)
		}
	} else {
		lg.put(aline{Ph: "start", Reason: fmt.Sprintf("%d journal(s) kept: %d open ops stay unresolved", len(js), len(pending))})
	}
	if replayOnly { // the journal was replayed by Start
		c.ReleaseAll()
		lg.put(aline{Ph: "done", Reason: "replay-only", Stats: c.LibStats()})
		c.Close()
		return nil
	}
	rng := rand.New(rand.NewSource(seed + time.Now().UnixNano()))
	if childProof {
		go runProof(metad, http, vol, id, cache, reqTimeout, lg, seed)
	}
	if childPair {
		go runPair(metad, http, vol, id, cache, reqTimeout, lg, seed)
	}
	top, errno := lookupOrMkdir(c, wire2.RootIno, id)
	if errno != 0 {
		return fmt.Errorf("top dir: %v", errno)
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	var dir uint64
	files := map[string]*childFile{}
	newDir := func() bool {
		seq++
		name := fmt.Sprintf("s%d", seq)
		lg.put(aline{Seq: seq, Ph: "intent", Kind: "mkdir", Dir: top, Name: name})
		ino, errno := c.LibMkdir(top, name)
		lg.put(aline{Seq: seq, Ph: "result", Kind: "mkdir", Dir: top, Name: name, Ino: ino, Errno: int(errno)})
		if errno != 0 {
			return false
		}
		dir = ino
		files = map[string]*childFile{}
		lg.put(aline{Ph: "dir", Dir: dir, Name: name})
		return true
	}
	for !newDir() {
		time.Sleep(200 * time.Millisecond)
	}
	nops := 0
	nextSync := time.Now()
	var pace <-chan time.Time
	if opRate > 0 { // bound the history (and the checker's memory) on fast backends
		tk := time.NewTicker(time.Second / time.Duration(opRate))
		defer tk.Stop()
		pace = tk.C
	}
	for {
		if pace != nil {
			<-pace
		}
		select {
		case <-stop:
			// graceful: everything flushed and released, then exit
			fs := c.LibFsync(dir)
			c.ReleaseAll()
			lg.put(aline{Ph: "done", Errno: int(fs), Stats: c.LibStats()})
			c.Close()
			return nil
		default:
		}
		nops++
		if nops%150 == 0 || dir == 0 {
			newDir()
			continue
		}
		var names []string
		for n := range files {
			names = append(names, n)
		}
		sort.Strings(names)
		x := rng.Intn(97)
		if time.Now().After(nextSync) { // durability points every 0.5-3 s
			x = 99
			nextSync = time.Now().Add(500*time.Millisecond + time.Duration(rng.Int63n(int64(2500*time.Millisecond))))
		}
		seq++
		a := aline{Seq: seq, Ph: "intent", Dir: dir}
		switch {
		case x < 45 || len(names) == 0:
			a.Kind, a.Name, a.Data = "create", fmt.Sprintf("f%d", seq), fmt.Sprintf("c%d-%d", seq, rng.Intn(1e6))
		case x < 70:
			n := names[rng.Intn(len(names))]
			a.Kind, a.Name, a.Ino, a.Data = "write", n, files[n].ino, fmt.Sprintf("w%d-%d", seq, rng.Intn(1e6))
		case x < 84:
			n := names[rng.Intn(len(names))]
			a.Kind, a.Name, a.Name2, a.Ino = "rename", n, fmt.Sprintf("r%d", seq), files[n].ino
		case x < 97:
			n := names[rng.Intn(len(names))]
			a.Kind, a.Name, a.Ino = "unlink", n, files[n].ino
		default:
			a.Kind = "fsync"
		}
		lg.put(a)
		t0 := time.Now().UnixNano()
		var errno syscall.Errno
		var ino uint64
		switch a.Kind {
		case "create":
			ino, errno = c.LibCreateFile(dir, a.Name, []byte(a.Data))
			if errno == 0 {
				files[a.Name] = &childFile{ino, a.Data}
			} else if ino != 0 {
				// created, data publish failed: the create may stand alone
				a.Ino = ino
			}
		case "write":
			errno = c.LibWriteFile(a.Ino, []byte(a.Data), true)
			if errno == 0 {
				files[a.Name].data = a.Data
			}
		case "rename":
			errno = c.LibRename(dir, a.Name, dir, a.Name2)
			if errno == 0 {
				files[a.Name2] = files[a.Name]
				delete(files, a.Name)
			}
		case "unlink":
			errno = c.LibUnlink(dir, a.Name)
			if errno == 0 {
				delete(files, a.Name)
			}
		case "fsync":
			// durability point for every result logged before it (seq < this)
			errno = c.LibFsync(dir)
		}
		r := a
		r.Ph, r.Errno, r.T = "result", int(errno), 0
		if ino != 0 {
			r.Ino = ino
		}
		if a.Kind == "fsync" {
			r.Upto = seq - 1
		}
		_ = t0
		lg.put(r)
		if errno != 0 && a.Kind != "fsync" {
			// unknown outcome (ETIMEDOUT in shared mode, EIO after a loss…):
			// resolve from metad, then re-sync the local picture
			resolve(c, lg, a)
			if errno == syscall.EIO || errno == syscall.ESTALE || errno == syscall.ETIMEDOUT {
				newDir() // start clean in a fresh subtree
			}
		}
		if len(files) > 40 {
			// keep the dir small
			continue
		}
	}
}

func lookupOrMkdir(c *client2.Client, parent uint64, name string) (uint64, syscall.Errno) {
	for try := 0; ; try++ {
		if in, errno := c.LibServerLookup(parent, name); errno == 0 {
			return in.Ino, 0
		}
		ino, errno := c.LibMkdir(parent, name)
		if errno == 0 || errno == syscall.EEXIST {
			if errno == 0 {
				return ino, 0
			}
			continue
		}
		if try > 100 {
			return 0, errno
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// resolve decides from metad whether an op of unknown outcome took effect.
func resolve(c *client2.Client, lg *alog, a aline) {
	if a.Kind == "fsync" || a.Kind == "mkdir" {
		return
	}
	// metad commits no shared op after its client deadline (Req.Dl), and an
	// attempt that started before it ends within FDB's 5 s transaction
	// limit: after that the outcome read below is final
	time.Sleep(6 * time.Second)
	for try := 0; try < 600; try++ {
		// what this mount acknowledged locally must reach metad first
		// (fsync); a lost lease answers EIO and metad is then the truth
		if e := c.LibFsync(a.Dir); e != 0 && e != syscall.EIO && e != syscall.ENOENT {
			time.Sleep(200 * time.Millisecond)
			continue
		}
		var apply bool
		data := ""
		in, errno := c.LibServerLookup(a.Dir, a.Name)
		if errno != 0 && errno != syscall.ENOENT {
			time.Sleep(500 * time.Millisecond)
			continue
		}
		switch a.Kind {
		case "create":
			apply = errno == 0
			if apply {
				data = string(in.Inline)
			}
		case "write":
			apply = errno == 0 && string(in.Inline) == a.Data
		case "unlink":
			apply = errno == syscall.ENOENT
		case "rename":
			in2, e2 := c.LibServerLookup(a.Dir, a.Name2)
			if e2 != 0 && e2 != syscall.ENOENT {
				time.Sleep(500 * time.Millisecond)
				continue
			}
			apply = e2 == 0 && in2.Ino == a.Ino
		}
		lg.put(aline{Seq: a.Seq, Ph: "resolve", Kind: a.Kind, Dir: a.Dir, Name: a.Name, Name2: a.Name2, Ino: a.Ino, Apply: &apply, Data: data})
		return
	}
}

// ---------------- check ----------------

type AckedReport struct {
	Holders        int
	Ops            int // ops with a result or resolution
	Acked          int // errno 0
	DurableAcked   int // acked and covered by a later successful fsync
	Resolved       int
	ReportedLost   int
	UnreportedLost int
	Conflicts      int
	Anomalies      []string
	PerHolder      map[string]map[string]int
	Inputs         []AckedInput `json:"-"` // what was checked (re-check with CheckAcked)
}

type AckedInput struct {
	ID        string
	Lines     []aline
	Final     map[uint64]map[string]string
	Conflicts []Conflict
}

func (r *AckedReport) bad(f string, a ...any) {
	if len(r.Anomalies) < 300 {
		r.Anomalies = append(r.Anomalies, fmt.Sprintf(f, a...))
	}
}

// Conflict: another client created Name in dir, sent at T (lease-breaking
// change). Maybe: the create's outcome is unknown; it counts iff the final
// tree has Name in Dir.
type Conflict struct {
	Dir   uint64 `json:"dir"`
	Name  string `json:"n"`
	T     int64  `json:"t"`
	Maybe bool   `json:"maybe,omitempty"`
}

type mfile struct {
	ino  uint64
	data string
	seq  uint64 // op that last set it
}

// CheckAcked checks one holder log against the final tree of its dirs
// (final: dir ino → name → inline content; conflict files excluded).
func CheckAcked(id string, lines []aline, final map[uint64]map[string]string, conflicts []Conflict, rep *AckedReport) {
	st := map[string]int{}
	results := map[uint64]aline{}
	resolved := map[uint64]bool{}
	intents := map[uint64]aline{}
	var lost []client2.LostOp
	type fs struct {
		dir  uint64
		upto uint64
		t    int64
	}
	var fsyncs []fs
	var seqs []uint64
	for _, a := range lines {
		switch a.Ph {
		case "intent":
			intents[a.Seq] = a
		case "result":
			results[a.Seq] = a
			if a.Kind == "fsync" && a.Errno == 0 {
				fsyncs = append(fsyncs, fs{a.Dir, a.Upto, intents[a.Seq].T})
			}
		case "resolve":
			r := a
			if a.Apply != nil && *a.Apply {
				r.Errno = 0
			} else {
				r.Errno = -1
			}
			r.Ph = "resolve"
			results[a.Seq] = r
			resolved[a.Seq] = true
			st["resolved"]++
		case "lost":
			lost = append(lost, a.Lost...)
		}
	}
	for s := range intents {
		seqs = append(seqs, s)
	}
	sort.Slice(seqs, func(i, j int) bool { return seqs[i] < seqs[j] })
	// client-level reads (runPair): every successful read returns exactly
	// the content of a version written to that inode
	pw := map[uint64]map[string]bool{}
	for _, a := range lines {
		if a.Ph == "pwrite" {
			if pw[a.Ino] == nil {
				pw[a.Ino] = map[string]bool{}
			}
			pw[a.Ino][a.Data] = true
		}
	}
	for _, a := range lines {
		if a.Ph != "read" || a.Errno != 0 {
			continue
		}
		st["reads"]++
		if vs := pw[a.Ino]; vs == nil || !vs[a.Data] {
			rep.bad("%s: client read of %s (ino %d, %.3f ms) returned %d bytes that no version of that inode had (%.24q)",
				id, a.Name, a.Ino, float64(a.T-a.Inv)/1e6, len(a.Data), a.Data)
		}
	}
	// client-level proofs (runProof): right after a reply that proved a
	// name exists or not, the same client's lookup / readdir agrees
	for _, a := range lines {
		if a.Ph != "proof" {
			continue
		}
		st["proofs"]++
		// only a definite answer can contradict (a lookup that timed out
		// in a partition said nothing)
		ok := true
		switch a.Data {
		case "exists":
			ok = a.Errno != int(syscall.ENOENT)
		case "absent":
			ok = a.Errno != 0
		case "lists":
			ok = a.Errno != 0 || a.Name2 == "has"
		}
		if !ok {
			rep.bad("%s: CONTRADICTION: %s %s answered %s (the name %s), then the same client's %s said errno %d %s",
				id, a.Kind, a.Name, a.Reason, a.Data, map[bool]string{true: "readdir", false: "lookup"}[a.Data == "lists"], a.Errno, a.Name2)
		}
	}
	// client-level reads, monotonic: once the reader has read version i of a
	// target, no later read of it returns an older one (a read never returns
	// data older than what this client has already been told)
	// (versions count per writer process: a restarted holder starts over)
	verOfData := func(d string) (int, int) {
		var v, pid int
		if _, err := fmt.Sscanf(d, "v%d-p%d-", &v, &pid); err != nil {
			return -1, 0
		}
		return v, pid
	}
	// a name renamed into place more than missBound before a lookup began
	// must be found: the reader's applier is the only thing that lags here
	// (its frames are received), and a client whose received frames wait
	// longer than its freshness bound asks metad
	renamed := map[string]int64{}
	for _, a := range lines {
		if a.Ph == "pren" {
			renamed[a.Name] = a.T
		}
	}
	for _, a := range lines {
		if a.Ph != "pmiss" {
			continue
		}
		st["misses"]++
		if rt, ok := renamed[a.Name]; ok && a.Inv-rt > int64(missBound) {
			rep.bad("%s: STALE ABSENCE: lookup of %s said ENOENT %.0f ms after it was renamed into place", id, a.Name, float64(a.Inv-rt)/1e6)
		}
	}
	seen := map[string]int{}
	curPid := 0
	for _, a := range lines {
		if a.Ph == "start" && a.Pid != 0 {
			curPid, seen = a.Pid, map[string]int{}
		}
		if a.Ph != "read" || a.Errno != 0 {
			continue
		}
		v, pid := verOfData(a.Data)
		if v < 0 || pid != curPid {
			continue
		}
		if m, ok := seen[a.Name]; ok && v < m {
			rep.bad("%s: STALE READ of %s: version %d after this client had read version %d", id, a.Name, v, m)
		}
		if v > seen[a.Name] {
			seen[a.Name] = v
		}
	}
	// which acknowledged ops did the client report lost?
	isLost := map[uint64]string{}
	dataLost := map[uint64]bool{}       // create applied, its first content lost (reported)
	lostAt := map[uint64]int64{}        // when the client reported it
	lostCreateIno := map[uint64]int64{} // ino → ack time of its lost create
	lostCreateAt := map[uint64]int64{}  // ino → when that loss was reported
	for _, l := range lost {
		if l.Op == wire2.OCreate {
			lostCreateIno[l.NewIno] = l.AckNs
			lostCreateAt[l.NewIno] = l.Time
		}
	}
	for _, s := range seqs {
		r, ok := results[s]
		if !ok || r.Errno != 0 || resolved[s] {
			continue
		}
		in := intents[s]
		for _, l := range lost {
			hit := false
			switch in.Kind {
			case "create":
				hit = l.Op == wire2.OCreate && l.Parent == in.Dir && l.Name == in.Name
			case "rename":
				hit = l.Op == wire2.ORename && l.Parent == in.Dir && l.Name == in.Name && l.Name2 == in.Name2
			case "unlink":
				hit = l.Op == wire2.OUnlink && l.Parent == in.Dir && l.Name == in.Name
			case "write":
				hit = l.Op == wire2.OPublish && l.Ino == in.Ino && l.AckNs >= in.T && l.AckNs <= r.T
			case "mkdir":
				hit = l.Op == wire2.OMkdir && l.Parent == in.Dir && l.Name == in.Name
			}
			if hit {
				isLost[s] = l.Reason
				lostAt[s] = l.Time
				break
			}
		}
		if _, ok := isLost[s]; !ok && in.Kind == "create" {
			// create + write + close: the create may have committed in an
			// earlier batch and only the data publish was lost
			for _, l := range lost {
				if l.Op == wire2.OPublish && l.Ino == r.Ino && l.AckNs >= in.T && l.AckNs <= r.T {
					dataLost[s] = true
					lostAt[s] = l.Time
				}
			}
		}
		if _, ok := isLost[s]; !ok && in.Kind == "write" {
			if t, ok := lostCreateIno[in.Ino]; ok && t <= r.T {
				isLost[s] = "folded into a lost create"
				lostAt[s] = lostCreateAt[in.Ino]
			}
		}
	}
	// durable acks must never be lost
	for _, s := range seqs {
		r, ok := results[s]
		if !ok || r.Errno != 0 || r.Kind == "fsync" || resolved[s] {
			continue
		}
		st["acked"]++
		rep.Acked++
		// durable: an fsync of its dir, called after the op returned and
		// before any loss of it was reported (an fsync after a reported
		// loss returns 0 again, as Linux reports a writeback error once)
		durable := false
		for _, f := range fsyncs {
			if f.dir == intents[s].Dir && s <= f.upto && f.t > r.T && (lostAt[s] == 0 || f.t < lostAt[s]) {
				durable = true
				break
			}
		}
		if durable {
			st["durable"]++
			rep.DurableAcked++
			if why, ok := isLost[s]; ok {
				rep.bad("%s: op %d %s %s was acknowledged as DURABLE (fsync returned 0 after it) but reported lost: %s", id, s, intents[s].Kind, intents[s].Name, why)
			} else if dataLost[s] {
				rep.bad("%s: op %d create %s was acknowledged as DURABLE (fsync returned 0 after it) but its content was reported lost", id, s, intents[s].Name)
			}
		}
	}
	// losses only where the contract names them: a conflicting change by
	// another client inside the lease's subtree before the loss was detected
	parentOf := map[uint64]uint64{}
	for _, a := range lines {
		if a.Ph == "result" && a.Kind == "mkdir" && a.Errno == 0 {
			parentOf[a.Ino] = a.Dir
		}
	}
	inSubtree := func(d, top uint64) bool {
		for i := 0; i < 64 && d != 0; i++ {
			if d == top {
				return true
			}
			d = parentOf[d]
		}
		return false
	}
	for _, l := range lost {
		rep.ReportedLost++
		st["reported_lost"]++
		if strings.HasPrefix(l.Reason, "lease broken") || strings.HasPrefix(l.Reason, "batch rejected") {
			ok := false
			for _, cf := range conflicts {
				if cf.Maybe {
					if _, ok := final[cf.Dir][cf.Name]; !ok {
						continue // it did not happen
					}
				}
				if inSubtree(cf.Dir, l.Lease) && cf.T <= l.Time {
					ok = true
				}
			}
			if !ok {
				rep.bad("%s: loss without a conflicting change in dir %d: %s %s (%s)", id, l.Lease, l.Op, l.Name, l.Reason)
			}
		} else if !strings.Contains(l.Reason, "chunk data") {
			rep.bad("%s: loss for a reason the contract does not name: %s %s: %s", id, l.Op, l.Name, l.Reason)
		}
	}
	// model: acknowledged (or resolved-applied) ops minus reported losses
	model := map[uint64]map[string]*mfile{}
	dirOf := func(d uint64) map[string]*mfile {
		if model[d] == nil {
			model[d] = map[string]*mfile{}
		}
		return model[d]
	}
	for _, s := range seqs {
		r, ok := results[s]
		if !ok || r.Errno != 0 {
			continue
		}
		if _, l := isLost[s]; l {
			continue
		}
		in := intents[s]
		m := dirOf(in.Dir)
		switch in.Kind {
		case "create":
			data := in.Data
			if resolved[s] {
				data = r.Data
			} else if dataLost[s] {
				data = ""
			}
			m[in.Name] = &mfile{ino: r.Ino, data: data, seq: s}
		case "write":
			for _, f := range m {
				if f.ino == in.Ino {
					f.data, f.seq = in.Data, s
				}
			}
		case "rename":
			if f := m[in.Name]; f != nil {
				delete(m, in.Name)
				f.seq = s
				m[in.Name2] = f
			}
		case "unlink":
			delete(m, in.Name)
		case "mkdir":
			dirOf(r.Ino)
		}
		rep.Ops++
	}
	// a failed op that was never resolved (the holder died first and the
	// run ended) may or may not have taken effect: its names are unknown
	unknown := map[string]bool{}
	for _, sq := range seqs {
		r, ok := results[sq]
		in := intents[sq]
		if (!ok || (r.Errno > 0 && !resolved[sq])) && in.Kind != "fsync" && in.Kind != "mkdir" {
			unknown[fmt.Sprint(in.Dir, "/", in.Name)] = true
			if in.Name2 != "" {
				unknown[fmt.Sprint(in.Dir, "/", in.Name2)] = true
			}
			st["unknown"]++
		}
	}
	for d, m := range model {
		got, ok := final[d]
		if !ok {
			if len(m) > 0 {
				rep.bad("%s: dir %d with %d acknowledged files is missing from metad", id, d, len(m))
			}
			continue
		}
		for n, f := range m {
			g, ok := got[n]
			if unknown[fmt.Sprint(d, "/", n)] {
				continue
			}
			switch {
			case !ok:
				rep.UnreportedLost++
				rep.bad("%s: UNREPORTED LOSS: dir %d %s (last set by op %d %s) acknowledged but missing", id, d, n, f.seq, intents[f.seq].Kind)
			case g != f.data:
				rep.UnreportedLost++
				rep.bad("%s: UNREPORTED LOSS: dir %d %s has %q, acknowledged %q (op %d %s)", id, d, n, g, f.data, f.seq, intents[f.seq].Kind)
			}
		}
		for n := range got {
			if _, ok := m[n]; !ok && !strings.HasPrefix(n, "cw-") && !unknown[fmt.Sprint(d, "/", n)] {
				rep.bad("%s: dir %d has %s, which no acknowledged op explains (a lost or failed op was applied?)", id, d, n)
			}
		}
	}
	rep.Conflicts += len(conflicts)
	if rep.PerHolder == nil {
		rep.PerHolder = map[string]map[string]int{}
	}
	rep.PerHolder[id] = st
}

// readTree: every dir of the holder below top (name → inline data).
func readTree(c *checker.Client, top uint64) (map[uint64]map[string]string, error) {
	out := map[uint64]map[string]string{}
	var walk func(d uint64) error
	walk = func(d uint64) error {
		m := map[string]string{}
		out[d] = m
		cur := ""
		for {
			var a *wire2.RespL
			for try := 0; try < 20; try++ {
				a, _ = c.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Cursor: cur, Limit: 2000}, Plus: true}, time.Minute)
				if a != nil && a.Errno == 0 {
					break
				}
				time.Sleep(500 * time.Millisecond)
			}
			if a == nil || a.Errno != 0 {
				return fmt.Errorf("readdir %d: %+v", d, a)
			}
			for i, e := range a.Dirents {
				if e.Type == "d" {
					if err := walk(e.Ino); err != nil {
						return err
					}
					continue
				}
				m[e.Name] = string(a.Inodes[i].Inline)
			}
			if a.Cursor == "" {
				return nil
			}
			cur = a.Cursor
		}
	}
	return out, walk(top)
}

var _ = filepath.Join

func flagSet(name string) *flag.FlagSet { return flag.NewFlagSet(name, flag.ExitOnError) }

// AckedChildMain parses the child's flags (sfs check-acked-child ...).
func AckedChildMain(args []string) error {
	fs := flagSet("check-acked-child")
	metad := fs.String("metad", "", "")
	http := fs.String("http", "", "")
	vol := fs.String("vol", "", "")
	id := fs.String("id", "", "")
	cache := fs.String("cache", "", "")
	logp := fs.String("log", "", "")
	seed := fs.Int64("seed", 1, "")
	rt := fs.Duration("req-timeout", 15*time.Second, "")
	ro := fs.Bool("replay-only", false, "replay the journal, release, exit")
	rate := fs.Int("op-rate", 0, "ops/s per holder (0 = as fast as it goes)")
	fs.BoolVar(&childPair, "pair", true, "also run the shared-mode writer/reader pair (client-level read check)")
	fs.BoolVar(&childStreamPause, "stream-pause", true, "pause the pair reader's and proof client Q's event appliers now and then (a lagging subscriber stream)")
	fs.BoolVar(&childProof, "proof", true, "also run the shared-mode racing pair (client-level: a lookup agrees with the reply before it)")
	pause := fs.Duration("open-pause", 0, "demo builds: pause inside each open (client2.SetOpenPauseForTest)")
	fs.DurationVar(&readerLag, "reader-lag", 0, "pair reader: per-event apply delay, 5 s on / 5 s off (its stream lags seconds)")
	fs.Parse(args)
	if *pause > 0 {
		client2.SetOpenPauseForTest(*pause)
	}
	return AckedChild(*metad, *http, *vol, *id, *cache, *logp, *seed, *rt, *ro, *rate)
}

// childPair: run runPair in every holder (default on).
var childPair = true

// missBound: a name renamed into place this long before a lookup began must
// be found by the pair's reader (its applier lags; its frames are received).
const missBound = time.Second

// childStreamPause: the stream-pause fault (default on): every 1-4 s the
// reader's (and Q's) event applier either stalls for 150 ms - 1.5 s or
// applies each event 10-50 ms late for 1-3 s, while its connection keeps
// receiving: its caches lag what metad answers it and what
// the frames it holds say.
var childStreamPause = true

func streamPauses(c *client2.Client, seed int64) {
	if !childStreamPause {
		return
	}
	go func() {
		rng := rand.New(rand.NewSource(seed))
		for {
			time.Sleep(time.Duration(1000+rng.Intn(3000)) * time.Millisecond)
			switch rng.Intn(3) {
			case 0: // caches dropped as on a resync: listings come back partial
				c.ResyncForTest()
				c.SlowApplyForTest(time.Duration(10+rng.Intn(40))*time.Millisecond, time.Duration(1000+rng.Intn(2000))*time.Millisecond)
			case 1:
				c.PauseApplyForTest(time.Duration(150+rng.Intn(1350)) * time.Millisecond)
			default: // slow: every event waits, so the caches sit between a create and its publish
				c.SlowApplyForTest(time.Duration(10+rng.Intn(40))*time.Millisecond, time.Duration(1000+rng.Intn(2000))*time.Millisecond)
			}
		}
	}()
}

// readerLag: the pair reader's applier sleeps this long per event in
// alternating 5 s windows, so its stream falls seconds behind and catches up.
var readerLag time.Duration

// pairLagWriter: the pair writer lags the same way (SFS_PAIR_LAG_WRITER=1).
var pairLagWriter = os.Getenv("SFS_PAIR_LAG_WRITER") != ""

// runPair: the client-level read check. A writer W (its own client, with
// leases: it creates the pair dir and edits fast, so it holds the dir's lease
// and its edits reach metad in batches) keeps replacing 8 target files (create a temp file with
// new content, rename it over the target: an edit) and logs each version's
// (ino, content) before the rename makes it visible; a reader R (another
// client, no leases, warm caches) keeps looking the targets up and reading
// them whole through the File API, and logs what each read returned with its
// invoke/complete times. R's lookups and reads inside W's leased dir see the
// committed state and never recall the lease. CheckAcked requires every successful read to return
// exactly the content of a version written to that inode (never empty,
// partial or another inode's). R's opens race W's rename events, which drop
// the replaced inode's data cache in R: the class of bug where an open kept a
// dropped cache and read back 0 bytes, invisible to the wire checker.
func runPair(metad, http, vol, id, cache string, reqTimeout time.Duration, lg *alog, seed int64) {
	mk := func(role string) *client2.Client {
		dir := cache + "-" + role
		os.RemoveAll(dir)
		cfg := client2.Config{Metad: metad, HTTP: http, Vol: vol, Cache: dir, ID: id + "-" + role, Mountpoint: "/" + id + "-" + role,
			ReqTimeout: reqTimeout, NoLeases: role == "pr"}
		c, err := client2.New(cfg)
		if err != nil {
			return nil
		}
		for c.Start() != nil {
			time.Sleep(time.Second)
		}
		return c
	}
	w, r := mk("pw"), mk("pr")
	if w == nil || r == nil {
		return
	}
	if readerLag > 0 {
		go func() {
			for on := true; ; on = !on {
				d := time.Duration(0)
				if on {
					d = readerLag
				}
				r.SetApplyDelayForTest(d)
				if pairLagWriter {
					w.SetApplyDelayForTest(d) // its settles then time out: it proceeds on a lagging cache
				}
				time.Sleep(5 * time.Second)
			}
		}()
	}
	var dir uint64
	for {
		var errno syscall.Errno
		if dir, errno = lookupOrMkdir(w, wire2.RootIno, id+"-pair"); errno == 0 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	targets := []string{"t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7"}
	// every 4th edit makes a brand-new name the reader has never seen and
	// reads right after the rename (a file one sandbox writes and another
	// reads): its lookup misses the reader's cache
	var fresh atomic.Value
	fresh.Store("")
	type renamedAt struct {
		name string
		t    time.Time
	}
	var rmu sync.Mutex
	var aged []renamedAt // new names, oldest first, read once more after missBound
	go func() {          // writer, ~50 edits/s
		rng := rand.New(rand.NewSource(seed + 77))
		for i := 0; ; i++ {
			time.Sleep(20 * time.Millisecond)
			t := targets[rng.Intn(len(targets))]
			if i%4 == 3 {
				t = fmt.Sprintf("n%d", i)
			}
			data := fmt.Sprintf("v%d-p%d-%d-%s", i, os.Getpid(), rng.Intn(1e6), strings.Repeat("x", rng.Intn(3000)))
			tmp := fmt.Sprintf(".%s.%d", t, i)
			var ino uint64
			var errno syscall.Errno
			if i%2 == 0 {
				ino, errno = w.LibCreateFile(dir, tmp, []byte(data)) // create with its content (one txn)
			} else { // the swarm's edit: create empty, write, fsync, close (a size-0 create event, then a publish)
				var f *client2.File
				if f, _, errno = w.Create(dir, tmp, 0o644, true, false); errno == 0 {
					ino = f.Ino
					if errno = f.WriteAt([]byte(data), 0); errno == 0 {
						errno = f.Fsync()
					}
					f.Close()
				}
			}
			if errno != 0 {
				continue
			}
			lg.put(aline{Ph: "pwrite", Ino: ino, Name: t, Data: data})
			if w.LibRename(dir, tmp, dir, t) == 0 && t[0] == 'n' {
				// the writer holds the dir's lease: its rename is visible to
				// others at batch commit (leaseread's contract), so it is "in
				// place" from its fsync on, the point an app would signal it
				if w.LibFsync(dir) != 0 {
					continue
				}
				lg.put(aline{Ph: "pren", Name: t}) // in place from now on (T)
				fresh.Store(t)
				rmu.Lock()
				aged = append(aged, renamedAt{t, time.Now()})
				rmu.Unlock()
			}
		}
	}()
	streamPauses(r, seed+79)
	rng := rand.New(rand.NewSource(seed + 78))
	cur, curUntil := "", time.Time{}
	for { // reader, ~200-500 reads/s
		t := targets[rng.Intn(len(targets))]
		if n := fresh.Swap("").(string); n != "" {
			cur, curUntil = n, time.Now().Add(300*time.Millisecond)
		}
		if cur != "" && time.Now().Before(curUntil) {
			t = cur // keep reading the new name for a while: its records arrive meanwhile
			time.Sleep(2 * time.Millisecond)
		} else {
			time.Sleep(5 * time.Millisecond)
		}
		rmu.Lock()
		if len(aged) > 0 && time.Since(aged[0].t) > missBound+100*time.Millisecond {
			if rng.Intn(2) == 0 {
				t = aged[0].name // renamed into place over missBound ago
			}
			aged = aged[1:]
		}
		rmu.Unlock()
		linv := time.Now().UnixNano()
		in, errno := r.Lookup(dir, t)
		if errno == syscall.ENOENT && t[0] == 'n' {
			lg.put(aline{Ph: "pmiss", Name: t, Inv: linv})
		}
		if errno != 0 {
			continue
		}
		inv := time.Now().UnixNano()
		f, errno := r.OpenIno(in.Ino, false)
		if errno != 0 {
			continue // replaced and gone meanwhile: nothing was read
		}
		got, _, errno := f.ReadAll()
		f.Close()
		lg.put(aline{Ph: "read", Ino: in.Ino, Name: t, Data: string(got), Errno: int(errno), Inv: inv})
	}
}

// childProof: run runProof in every holder (default on).
var childProof = true

// runProof: the client-level "never contradict the server" check. Two
// shared-mode clients P and Q race on the same names in a fresh dir per
// round; each logs, right after an op whose reply proves a fact about a name,
// what its own next lookup (or readdir) said. Names in a round only ever go
// one way (g: created, never removed; u: removed, never re-created; n: a
// rename target, never removed; e: a dir that gets a child or is removed),
// so a disagreeing lookup can only be the client answering from a state
// older than the reply it just had (its stream lags the reply: the other
// client's change has not reached it yet). git: mkdir objects/ab -> EEXIST,
// then create objects/ab/tmp_obj -> ENOENT.
func runProof(metad, http, vol, id, cache string, reqTimeout time.Duration, lg *alog, seed int64) {
	mk := func(role string) *client2.Client {
		dir := cache + "-" + role
		os.RemoveAll(dir)
		cfg := client2.Config{Metad: metad, HTTP: http, Vol: vol, Cache: dir, ID: id + "-" + role, Mountpoint: "/" + id + "-" + role,
			ReqTimeout: reqTimeout, NoLeases: true}
		c, err := client2.New(cfg)
		if err != nil {
			return nil
		}
		for c.Start() != nil {
			time.Sleep(time.Second)
		}
		return c
	}
	p, q := mk("xp"), mk("xq")
	if p == nil || q == nil {
		return
	}
	streamPauses(q, seed+92)
	var top uint64
	for {
		var errno syscall.Errno
		if top, errno = lookupOrMkdir(p, wire2.RootIno, id+"-proof"); errno == 0 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	en := func(e syscall.Errno) string {
		if e == 0 {
			return "ok"
		}
		return e.Error()
	}
	proof := func(op, name string, opE syscall.Errno, want string, got syscall.Errno, extra string) {
		lg.put(aline{Ph: "proof", Kind: op, Name: name, Reason: en(opE), Data: want, Errno: int(got), Name2: extra})
	}
	rng := rand.New(rand.NewSource(seed + 91))
	for k := 0; ; k++ {
		time.Sleep(time.Duration(20+rng.Intn(30)) * time.Millisecond)
		rd, errno := p.LibMkdir(top, fmt.Sprintf("r%d", k))
		if errno != 0 {
			continue
		}
		// setup by P: u (a file both will unlink), e (a dir P fills while Q
		// removes it), each client's rename source
		if _, e := p.LibCreateFile(rd, "u", []byte("u")); e != 0 {
			continue
		}
		ed, e := p.LibMkdir(rd, "e")
		if e != 0 {
			continue
		}
		p.LibCreateFile(rd, "sp", []byte("p"))
		q.LibCreateFile(rd, "sq", []byte("q")) // through Q: Q has its own reply for it
		// Q must know rd (as a client that saw it): a lookup through its cache
		qd, e := q.Lookup(top, fmt.Sprintf("r%d", k))
		if e != 0 || qd.Ino != rd {
			continue
		}
		q.Readdir(rd) // Q caches rd's listing: the stale view a lagging stream keeps
		q.Readdir(ed)
		var wg sync.WaitGroup
		for _, c := range []*client2.Client{p, q} {
			wg.Add(1)
			go func(c *client2.Client, me string) {
				defer wg.Done()
				// mkdir g (racing): EEXIST or ok proves g exists
				_, e := c.Mkdir(rd, "g", 0o755)
				if e == 0 || e == syscall.EEXIST {
					in, le := c.Lookup(rd, "g")
					proof("mkdir", "g", e, "exists", le, "")
					if le == 0 {
						f, _, ce := c.Create(in.Ino, "f", 0o644, true, false)
						if ce == 0 {
							f.Close()
						}
						if ce == 0 || ce == syscall.EEXIST {
							_, le := c.Lookup(in.Ino, "f")
							proof("create-excl", "g/f", ce, "exists", le, "")
						} else {
							proof("create-excl", "g/f", ce, "exists", ce, "create in g failed") // g exists: its create must not fail
						}
					}
				}
				// unlink u (racing): ENOENT or ok proves u is gone
				e = c.Unlink(rd, "u")
				if e == 0 || e == syscall.ENOENT {
					_, le := c.Lookup(rd, "u")
					proof("unlink", "u", e, "absent", le, "")
				}
				// rename own source onto n, no replace: EEXIST or ok proves n exists
				e = c.Rename(rd, "s"+me, rd, "n", 1)
				if e == 0 || e == syscall.EEXIST {
					_, le := c.Lookup(rd, "n")
					proof("rename-noreplace", "n", e, "exists", le, "")
				}
				if me == "p" { // fill e
					_, e := c.LibCreateFile(ed, "x", []byte("x"))
					if e == syscall.ENOENT { // Q removed e first: e is gone
						_, le := c.Lookup(rd, "e")
						proof("create-in", "e/x", e, "absent", le, "")
					}
				} else { // remove e
					e := c.LibRmdir(rd, "e")
					switch e {
					case syscall.ENOTEMPTY: // e has a child
						ls, le := c.Readdir(ed)
						has := "missing"
						for _, d := range ls {
							if d.Name == "x" {
								has = "has"
							}
						}
						proof("rmdir", "e", e, "lists", le, has)
					case 0, syscall.ENOENT:
						_, le := c.Lookup(rd, "e")
						proof("rmdir", "e", e, "absent", le, "")
					}
				}
			}(c, map[*client2.Client]string{p: "p", q: "q"}[c])
		}
		wg.Wait()
	}
}
