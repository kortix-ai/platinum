package client2

// A deleted volume. metad ends every session of a volume being dropped, and
// refuses a hello for it, with FError code wire2.CodeVolumeDeleted. The
// client then stops reconnecting and every call, waiting or new, fails at
// once with ENODEV: the mount answers instead of hanging, and unmounts. A
// lease batch not yet committed is reported lost (loss.go), never dropped
// silently.

import (
	"errors"
	"syscall"
)

var errGone = errors.New("volume deleted")

// errnoGone: what every call on a deleted volume answers.
const errnoGone = syscall.ENODEV

type goneState struct {
	ch   chan struct{}
	why  string
	once bool
}

// setGone marks the volume deleted (once) and wakes every waiting call.
func (c *Client) setGone(why string) {
	c.gmu.Lock()
	defer c.gmu.Unlock()
	if c.gone.once {
		return
	}
	c.gone.once, c.gone.why = true, why
	close(c.gone.ch)
	c.logf("volume %s deleted (%s): every call fails with ENODEV from now on", c.cfg.Vol, why)
}

// Gone: the volume was deleted (and why), as metad said.
func (c *Client) Gone() (bool, string) {
	c.gmu.Lock()
	defer c.gmu.Unlock()
	return c.gone.once, c.gone.why
}

func (c *Client) isGone() bool {
	select {
	case <-c.gone.ch:
		return true
	default:
		return false
	}
}
