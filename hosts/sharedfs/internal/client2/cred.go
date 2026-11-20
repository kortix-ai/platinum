package client2

import (
	"os"
	"strings"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The control plane's credential for this client's volume (metad/access.go).
// It is read at every connect (the hello carries it) and polled while the
// connection is up: a new one (the host-agent renews it before it expires,
// or widens it to read/write) goes to metad in band (FCred), so a refresh
// never costs a reconnect. Only to a metad that checked the hello's
// credential (HelloOK.Access): an older metad would drop the connection on
// the unknown frame.

func (c *Client) cred() string {
	if c.cfg.Cred == nil {
		return ""
	}
	return c.cfg.Cred()
}

func (c *Client) credApplied(a wire2.Access) {
	c.logf("credential accepted mode=%s expires=%s", a.Mode, time.Unix(a.Exp, 0).UTC().Format(time.RFC3339))
	if c.cfg.OnCred != nil {
		c.cfg.OnCred(a.Nonce)
	}
}

func (k *conn) credLoop(stop chan struct{}) {
	if k.c.cfg.Cred == nil {
		return
	}
	poll := k.c.cfg.CredPoll
	if poll <= 0 {
		poll = time.Second
	}
	t := time.NewTicker(poll)
	defer t.Stop()
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		tok := k.c.cred()
		k.wmu.Lock()
		gen := k.gen
		var err error
		if k.up && k.hello.Access != nil && tok != "" && tok != k.credSent {
			if err = wire.WriteFrame(k.bw, wire2.FCred, wire2.Cred{Cred: tok}); err == nil {
				err = k.bw.Flush()
			}
			if err == nil {
				k.credSent = tok
			}
		}
		k.wmu.Unlock()
		if err != nil {
			k.broken(gen, err)
		}
	}
}

// CredFile is a Config.Cred that reads the credential from a file the
// host-agent rewrites (atomically) when it renews it; the file is read again
// only when its modification time or size changed.
func CredFile(path string) func() string {
	var mu sync.Mutex
	var mt time.Time
	var size int64 = -1
	var tok string
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		st, err := os.Stat(path)
		if err != nil {
			return tok // gone: keep the last one; metad ends the session at its expiry
		}
		if st.ModTime().Equal(mt) && st.Size() == size {
			return tok
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return tok
		}
		mt, size, tok = st.ModTime(), st.Size(), strings.TrimSpace(string(b))
		return tok
	}
}
