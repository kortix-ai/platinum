package main

import (
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/google/nftables"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
	"github.com/mdlayher/netlink"
)

// Each invocation owns its connection and batch. Never cache schema or a kernel
// connection across reconciliation, and never write anything except these three
// source membership sets. A failed/ambiguous ACK is safe to replay via nft add.
var tryNativeTapBindings = addTapBindingsNative
var newBindingConn = func() (*nftables.Conn, error) {
	return nftables.New(nftables.AsLasting(), nftables.WithSockOptions(func(c *netlink.Conn) error {
		return c.SetDeadline(time.Now().Add(250 * time.Millisecond))
	}))
}

type tapBindingAdd struct{ set, val string }
type nativeBindingGroup struct {
	name  string
	typ   nftables.SetDatatype
	elems []nftables.SetElement
}

// Build the same padded concat keys nft uses: ifname occupies 16 bytes and
// each following component occupies a multiple of four bytes (MAC: eight).
func nativeBindingGroups(tap string, adds []tapBindingAdd) ([]nativeBindingGroup, error) {
	if tap == "" || len(tap) >= 16 || strings.ContainsRune(tap, 0) {
		return nil, fmt.Errorf("invalid binding interface")
	}
	var groups []nativeBindingGroup
	for _, a := range adds {
		var typ nftables.SetDatatype
		var val []byte
		switch a.set {
		case l2iso.SetTapIP:
			typ = nftables.TypeIPAddr
			val = net.ParseIP(a.val).To4()
		case l2iso.SetTapMAC:
			typ = nftables.TypeEtherAddr
			mac, err := net.ParseMAC(a.val)
			if err == nil && len(mac) == 6 {
				val = mac
			}
		case l2iso.SetTapIP6:
			typ = nftables.TypeIP6Addr
			ip := net.ParseIP(a.val)
			if ip != nil && ip.To4() == nil {
				val = ip.To16()
			}
		default:
			return nil, fmt.Errorf("unexpected binding set %q", a.set)
		}
		if val == nil {
			return nil, fmt.Errorf("invalid binding value for %s", a.set)
		}
		concat, err := nftables.ConcatSetType(nftables.TypeIFName, typ)
		if err != nil {
			return nil, err
		}
		key := make([]byte, concat.Bytes)
		copy(key[:16], tap)
		copy(key[16:], val)
		i := 0
		for i < len(groups) && groups[i].name != a.set {
			i++
		}
		if i == len(groups) {
			groups = append(groups, nativeBindingGroup{name: a.set, typ: concat})
		}
		groups[i].elems = append(groups[i].elems, nftables.SetElement{Key: key})
	}
	return groups, nil
}

func bindingSchemaOK(s *nftables.Set, table *nftables.Table, g nativeBindingGroup) bool {
	return s != nil && s.Table != nil && s.Table.Name == table.Name && s.Table.Family == table.Family && s.Name == g.name &&
		s.KeyType == g.typ && !s.Anonymous && !s.Constant && !s.Interval && !s.AutoMerge && !s.IsMap &&
		!s.HasTimeout && !s.Dynamic && s.Timeout == 0
}

func addTapBindingsNative(tap string, adds []tapBindingAdd) error {
	groups, err := nativeBindingGroups(tap, adds)
	if err != nil {
		return err
	}
	if len(groups) == 0 {
		return nil
	}
	c, err := newBindingConn()
	if err != nil {
		return err
	}
	defer c.CloseLasting()
	table := &nftables.Table{Family: nftables.TableFamilyBridge, Name: l2iso.BridgeTable}
	// Validate ALL live schemas before queueing. No partial batch may be flushed
	// when a later lookup/encoding fails. External ruleset replacement may still
	// race us as with nft. Kernel length checks cannot detect equal-length semantic
	// replacement. This getter does not expose expressions such as counters;
	// these do not change membership key encoding.
	sets := make([]*nftables.Set, len(groups))
	for i, g := range groups {
		s, err := c.GetSetByName(table, g.name)
		if err != nil {
			return err
		}
		if !bindingSchemaOK(s, table, g) {
			return fmt.Errorf("unexpected schema for %s", g.name)
		}
		sets[i] = s
	}
	for i, g := range groups {
		if err := c.SetAddElements(sets[i], g.elems); err != nil {
			return err
		}
	}
	return c.Flush()
}
