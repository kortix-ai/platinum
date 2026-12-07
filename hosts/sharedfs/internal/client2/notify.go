package client2

// Change notifications out of the client: "these paths under the mount
// changed because of another client", driven by the event stream, so a
// layer above (a guest-serving hub, an editor's index) can drop its own
// caches without polling. Own changes are not reported (the layer above saw
// them go through the mount).
//
// In process: Config.OnChange (a ChangeSink, or ChangeFunc). Out of
// process: Config.ChangeURL, POSTed as JSON {"mount":..,"changes":[...]}
// (NewHTTPChangeSink). Delivery is batched (≤ 20 ms, ≤ 1000 changes) and
// bounded: if the consumer falls behind by more than 100k changes, or a post
// fails, the backlog is replaced by one {"kind":"resync","path":"/"}
// (= "everything may have changed"); a stream resync is reported the same way.

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Change is one changed path (relative to the mount root, "/a/b").
type Change struct {
	Path  string `json:"path"` // "" if this mount cannot name it (not cached here); see Ino
	Kind  string `json:"kind"` // create | remove | rename-from | rename-to | modify | attr | resync
	Ino   uint64 `json:"ino,omitempty"`
	Dir   bool   `json:"dir,omitempty"`
	By    string `json:"by,omitempty"`    // writer's client id
	Stamp string `json:"stamp,omitempty"` // log position of the change
}

const (
	ChangeCreate     = "create"
	ChangeRemove     = "remove"
	ChangeRenameFrom = "rename-from"
	ChangeRenameTo   = "rename-to"
	ChangeModify     = "modify"
	ChangeAttr       = "attr"
	ChangeResync     = "resync"
)

// ChangeSink receives batches of changes, in log order, from one goroutine.
type ChangeSink interface{ Changes([]Change) }

// ChangeFunc adapts a function to ChangeSink.
type ChangeFunc func([]Change)

func (f ChangeFunc) Changes(cs []Change) { f(cs) }

type changeQ struct {
	mu    sync.Mutex
	cond  *sync.Cond
	q     []Change
	over  bool
	sinks []ChangeSink
}

const changeQMax = 100000

func (c *Client) startChanges() {
	var sinks []ChangeSink
	if c.cfg.OnChange != nil {
		sinks = append(sinks, c.cfg.OnChange)
	}
	if c.cfg.ChangeURL != "" {
		sinks = append(sinks, NewHTTPChangeSink(c.cfg.ChangeURL, c.cfg.ID))
	}
	if len(sinks) == 0 {
		return
	}
	cq := &changeQ{sinks: sinks}
	cq.cond = sync.NewCond(&cq.mu)
	c.chq = cq
	go cq.run(c.stop)
}

func (cq *changeQ) push(chs ...Change) {
	cq.mu.Lock()
	if len(cq.q)+len(chs) > changeQMax {
		cq.q, cq.over = nil, true
	} else if !cq.over {
		cq.q = append(cq.q, chs...)
	}
	cq.cond.Signal()
	cq.mu.Unlock()
}

func (cq *changeQ) run(stop chan struct{}) {
	go func() { <-stop; cq.mu.Lock(); cq.cond.Broadcast(); cq.mu.Unlock() }()
	for {
		cq.mu.Lock()
		for len(cq.q) == 0 && !cq.over {
			select {
			case <-stop:
				cq.mu.Unlock()
				return
			default:
			}
			cq.cond.Wait()
		}
		cq.mu.Unlock()
		time.Sleep(20 * time.Millisecond) // batch
		cq.mu.Lock()
		q, over := cq.q, cq.over
		if len(q) > 1000 {
			q = q[:1000]
		}
		cq.q = cq.q[len(q):]
		cq.over = false
		cq.mu.Unlock()
		if over {
			q = []Change{{Path: "/", Kind: ChangeResync}}
		}
		for _, s := range cq.sinks {
			s.Changes(q)
		}
	}
}

// afterEvent (from applyEvent): dir versions for every applied entry change,
// change notifications for other clients' changes.
func (c *Client) afterEvent(e *wire2.Event, own bool) {
	if e.Kind == wire2.EvAttr || e.Kind == wire2.EvPublish {
		ino := e.Ino
		if ino == 0 && e.Inode != nil {
			ino = e.Inode.Ino
		}
		c.xc.drop(ino) // xattr changes log EvAttr
	}
	switch e.Kind {
	case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink:
		if e.By != wire2.LandBy && e.Ino != 0 {
			c.xc.put(nil, e.Ino) // a new inode: none yet (a later set logs EvAttr after this)
		}
	}
	switch e.Kind {
	case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink, wire2.EvUnlink, wire2.EvRmdir:
		c.dirChangedAt(e.Parent, e.WallNs)
		if e.Kind != wire2.EvUnlink && e.Kind != wire2.EvRmdir {
			c.names.note(e.Ino, e.Name)
		}
	case wire2.EvRename:
		c.dirChangedAt(e.Parent, e.WallNs)
		c.dirChangedAt(e.Parent2, e.WallNs)
		if e.Flags&2 == 0 {
			c.names.note(e.Ino, e.Name2)
		}
	}
	if own || c.chq == nil {
		return
	}
	ch := func(path, kind string, ino uint64, dir bool) Change {
		return Change{Path: path, Kind: kind, Ino: ino, Dir: dir, By: e.By, Stamp: e.Stamp}
	}
	isDir := e.Inode != nil && e.Inode.Type == "d"
	switch e.Kind {
	case wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink:
		c.chq.push(ch(c.childPath(e.Parent, e.Name), ChangeCreate, e.Ino, e.Kind == wire2.EvMkdir))
	case wire2.EvUnlink, wire2.EvRmdir:
		c.chq.push(ch(c.childPath(e.Parent, e.Name), ChangeRemove, e.Ino, e.Kind == wire2.EvRmdir))
	case wire2.EvRename:
		c.chq.push(ch(c.childPath(e.Parent, e.Name), ChangeRenameFrom, e.Ino, isDir),
			ch(c.childPath(e.Parent2, e.Name2), ChangeRenameTo, e.Ino, isDir))
	case wire2.EvPublish, wire2.EvAttr:
		ino := e.Ino
		if ino == 0 && e.Inode != nil {
			ino = e.Inode.Ino
		}
		kind := ChangeModify
		if e.Kind == wire2.EvAttr {
			kind = ChangeAttr
		}
		c.chq.push(ch(c.inoPath(ino), kind, ino, isDir))
	}
}

func (c *Client) afterResync() {
	c.dvers.all()
	if c.chq != nil {
		c.chq.push(Change{Path: "/", Kind: ChangeResync})
	}
}

// childPath names parent/name under the mount ("" if parent is unknown).
func (c *Client) childPath(parent uint64, name string) string {
	p := c.inoPath(parent)
	if p == "" {
		return ""
	}
	if p == "/" {
		return "/" + name
	}
	return p + "/" + name
}

// inoPath names an inode under the mount: the kernel's tree if it knows the
// node, else the cached parents and listings; "" if neither can.
func (c *Client) inoPath(ino uint64) string {
	if ino == wire2.RootIno {
		return "/"
	}
	if kn := c.knode(ino); kn != nil {
		if p := kn.Path(nil); p != "" {
			return "/" + p
		}
	}
	var parts []string
	cur := ino
	for steps := 0; cur != wire2.RootIno && steps < 256; steps++ {
		p := c.parentOf(cur)
		if p == 0 {
			return ""
		}
		name := ""
		c.mu.Lock()
		if d := c.dirs[p]; d != nil {
			for n, e := range d.ents {
				if e.Ino == cur {
					name = n
					break
				}
			}
		}
		c.mu.Unlock()
		if name == "" {
			name = c.names.get(cur)
		}
		if name == "" {
			return ""
		}
		parts = append(parts, name)
		cur = p
	}
	if cur != wire2.RootIno {
		return ""
	}
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	return "/" + strings.Join(parts, "/")
}

// ---- HTTP poster ----

type httpSink struct {
	url, mount string
	hc         *http.Client
	failed     bool
}

// NewHTTPChangeSink posts each batch as JSON {"mount": id, "changes": [...]}
// to url (3 tries, 5 s each). After a batch could not be delivered, the next
// post starts with a resync change.
func NewHTTPChangeSink(url, mount string) ChangeSink {
	return &httpSink{url: url, mount: mount, hc: &http.Client{Timeout: 5 * time.Second}}
}

func (h *httpSink) Changes(cs []Change) {
	if h.failed {
		cs = append([]Change{{Path: "/", Kind: ChangeResync}}, cs...)
	}
	b, _ := json.Marshal(map[string]any{"mount": h.mount, "changes": cs})
	for try := 0; try < 3; try++ {
		resp, err := h.hc.Post(h.url, "application/json", bytes.NewReader(b))
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode/100 == 2 {
				h.failed = false
				return
			}
		}
		time.Sleep(time.Duration(try+1) * 200 * time.Millisecond)
	}
	h.failed = true
}

// nameMap: the last name an inode was seen under (events), for paths of
// entries whose parent listing is not cached here.
type nameMap struct {
	mu sync.Mutex
	m  map[uint64]string
}

func (n *nameMap) note(ino uint64, name string) {
	if ino == 0 || name == "" {
		return
	}
	n.mu.Lock()
	if n.m == nil || len(n.m) > 1<<20 {
		n.m = map[uint64]string{}
	}
	n.m[ino] = name
	n.mu.Unlock()
}

func (n *nameMap) get(ino uint64) string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.m[ino]
}
