package metad

import (
	"errors"
	"fmt"
	"sync/atomic"
)

// A volume's org: whose block-volume store holds its chunks (orgstore.go).
// One row per volume, (prefix-vorg, volume) -> org, written by the first
// client or files-API call that names it and never changed: a hello or call
// naming another org is refused, so a volume's chunks never land in two
// orgs' stores. A volume whose row is absent (made before orgs, or by
// clients that name none) keeps using the base store.

var errOrgMismatch = errors.New("volume belongs to another org")

func (s *Server) vorgKey(vol string) []byte { return pack(s.cfg.Prefix+"-vorg", vol) }

// volOrg holds a volume's org once read (empty: none recorded).
type volOrg struct {
	v      atomic.Pointer[string]
	loaded atomic.Bool
}

// org is the volume's recorded org ("" when none), read once.
func (v *Volume) org() (string, error) {
	if v.vorg.loaded.Load() {
		return *v.vorg.v.Load(), nil
	}
	r, err := v.srv.kv.Read(func(tx Tx) (any, error) { return tx.Get(v.srv.vorgKey(v.name)).Get() })
	if err != nil {
		return "", err
	}
	b, _ := r.([]byte)
	o := string(b)
	v.vorg.v.Store(&o)
	v.vorg.loaded.Store(true)
	return o, nil
}

// SetVolOrg records org as volume vol's (the control plane's metering pass
// names every volume's org; a volume this metad has not opened yet gets
// its row all the same). A volume recorded with another org refuses.
func (s *Server) SetVolOrg(vol, org string) error {
	if !validOrg(org) {
		return errBadOrg
	}
	s.mu.Lock()
	v := s.vols[vol]
	s.mu.Unlock()
	if v == nil {
		v = &Volume{srv: s, name: vol}
	}
	return v.setOrg(org)
}

// setOrg records org as the volume's (a no-op when it already is; "" names
// none and changes nothing). A volume recorded with another org refuses.
func (v *Volume) setOrg(org string) error {
	if org == "" {
		return nil
	}
	if !validOrg(org) {
		return errBadOrg
	}
	cur, err := v.org()
	if err != nil {
		return err
	}
	if cur == org {
		return nil
	}
	if cur != "" {
		return fmt.Errorf("%w (%s)", errOrgMismatch, cur)
	}
	r, _, _, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		k := v.srv.vorgKey(v.name)
		if b := must(tx.Get(k)); b != nil {
			return string(b), nil
		}
		tx.Set(k, []byte(org))
		return org, nil
	})
	if err != nil {
		return err
	}
	got := r.(string)
	v.vorg.v.Store(&got)
	v.vorg.loaded.Store(true)
	if got != org {
		return fmt.Errorf("%w (%s)", errOrgMismatch, got)
	}
	return nil
}

// chunks is the store of the volume's org.
func (v *Volume) chunks() (*ChunkStore, error) {
	o, err := v.org()
	if err != nil {
		return nil, err
	}
	return v.srv.orgs.For(o)
}
