package main

// The nftables Go library does not encode object-map elements (OBJREF).
// Keep this small batch restricted to the same NEWOBJ + NEWSETELEM operations
// as meterBindLocked's script. No table, schema, rule or counter is cached.
import (
	"encoding/binary"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/google/nftables"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

var tryNativeMeterBind = bindMeterNative

type meterNetlink interface {
	SendMessages([]netlink.Message) ([]netlink.Message, error)
	Receive() ([]netlink.Message, error)
	Execute(netlink.Message) ([]netlink.Message, error)
	Close() error
}

var openMeterNetlink = func() (meterNetlink, error) {
	c, err := netlink.Dial(unix.NETLINK_NETFILTER, nil)
	if err != nil {
		return nil, err
	}
	if err := c.SetDeadline(time.Now().Add(250 * time.Millisecond)); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}

func meterBE32(v uint32) []byte                         { b := make([]byte, 4); binary.BigEndian.PutUint32(b, v); return b }
func meterAttrs(a ...netlink.Attribute) ([]byte, error) { return netlink.MarshalAttributes(a) }
func meterAttrString(typ uint16, s string) netlink.Attribute {
	return netlink.Attribute{Type: typ, Data: append([]byte(s), 0)}
}

func meterBindMessages(b *meterBinding) ([]netlink.Message, error) {
	sid, ep, ok := parseMeterCounterName(b.counter)
	if !ok || sid != b.sandboxID || ep != b.epoch {
		return nil, fmt.Errorf("invalid meter identity")
	}
	ip4 := net.ParseIP(b.ip4).To4()
	if ip4 == nil {
		return nil, fmt.Errorf("invalid meter IPv4")
	}
	keys := []struct {
		name string
		key  []byte
	}{{"m4", ip4}}
	if b.ip6 != "" {
		ip := net.ParseIP(b.ip6)
		if ip == nil || ip.To4() != nil {
			return nil, fmt.Errorf("invalid meter IPv6")
		}
		keys = append(keys, struct {
			name string
			key  []byte
		}{"m6", ip.To16()})
	}
	// nfgenmsg: family, version, big-endian resource id.
	header := []byte{unix.NFPROTO_INET, 0, 0, 0}
	msg := func(op uint16, attrs []byte) netlink.Message {
		return netlink.Message{Header: netlink.Header{Type: netlink.HeaderType(unix.NFNL_SUBSYS_NFTABLES<<8 | op), Flags: netlink.Request | netlink.Acknowledge | netlink.Create}, Data: append(append([]byte{}, header...), attrs...)}
	}
	counter, err := meterAttrs(
		meterAttrString(unix.NFTA_OBJ_TABLE, meterTable), meterAttrString(unix.NFTA_OBJ_NAME, b.counter),
		netlink.Attribute{Type: unix.NFTA_OBJ_TYPE, Data: meterBE32(unix.NFT_OBJECT_COUNTER)},
		// Empty initial count: explicit zero packets and bytes, as nft add counter.
		netlink.Attribute{Type: unix.NFTA_OBJ_DATA | unix.NLA_F_NESTED, Data: mustMeterCounterZeros()},
	)
	if err != nil {
		return nil, err
	}
	out := []netlink.Message{{Header: netlink.Header{Type: unix.NFNL_MSG_BATCH_BEGIN, Flags: netlink.Request}, Data: []byte{0, 0, 0, unix.NFNL_SUBSYS_NFTABLES}}, msg(unix.NFT_MSG_NEWOBJ, counter)}
	for _, k := range keys {
		key, err := meterAttrs(netlink.Attribute{Type: unix.NFTA_DATA_VALUE, Data: k.key})
		if err != nil {
			return nil, err
		}
		elem, err := meterAttrs(netlink.Attribute{Type: unix.NFTA_SET_ELEM_KEY | unix.NLA_F_NESTED, Data: key}, meterAttrString(unix.NFTA_SET_ELEM_OBJREF, b.counter))
		if err != nil {
			return nil, err
		}
		elems, err := meterAttrs(netlink.Attribute{Type: 1 | unix.NLA_F_NESTED, Data: elem})
		if err != nil {
			return nil, err
		}
		attrs, err := meterAttrs(meterAttrString(unix.NFTA_SET_ELEM_LIST_TABLE, meterTable), meterAttrString(unix.NFTA_SET_ELEM_LIST_SET, k.name), netlink.Attribute{Type: unix.NFTA_SET_ELEM_LIST_ELEMENTS | unix.NLA_F_NESTED, Data: elems})
		if err != nil {
			return nil, err
		}
		out = append(out, msg(unix.NFT_MSG_NEWSETELEM, attrs))
	}
	out = append(out, netlink.Message{Header: netlink.Header{Type: unix.NFNL_MSG_BATCH_END, Flags: netlink.Request}, Data: []byte{0, 0, 0, unix.NFNL_SUBSYS_NFTABLES}})
	return out, nil
}

func mustMeterCounterZeros() []byte {
	// Fixed-size attributes cannot fail to marshal.
	b, _ := meterAttrs(netlink.Attribute{Type: unix.NFTA_COUNTER_BYTES, Data: make([]byte, 8)}, netlink.Attribute{Type: unix.NFTA_COUNTER_PACKETS, Data: make([]byte, 8)})
	return b
}

// Check live object-map schemas, not just key lengths: a same-length integer
// map is not an IPv4 identity. Do not cache across ruleset self-healing.
func validateMeterMap(c meterNetlink, name string, keyType, keyLen uint32) error {
	attrs, err := meterAttrs(meterAttrString(unix.NFTA_SET_TABLE, meterTable), meterAttrString(unix.NFTA_SET_NAME, name))
	if err != nil {
		return err
	}
	replies, err := c.Execute(netlink.Message{Header: netlink.Header{Type: unix.NFNL_SUBSYS_NFTABLES<<8 | unix.NFT_MSG_GETSET, Flags: netlink.Request}, Data: append([]byte{unix.NFPROTO_INET, 0, 0, 0}, attrs...)})
	if err != nil {
		return err
	}
	if len(replies) != 1 || len(replies[0].Data) < 4 || replies[0].Data[0] != unix.NFPROTO_INET {
		return fmt.Errorf("invalid meter map response")
	}
	as, err := netlink.UnmarshalAttributes(replies[0].Data[4:])
	if err != nil {
		return err
	}
	vals := map[uint16][]byte{}
	for _, a := range as {
		if _, ok := vals[a.Type]; ok {
			return fmt.Errorf("duplicate meter map attribute")
		}
		vals[a.Type] = a.Data
	}
	eq := func(k uint16, v uint32) bool { return len(vals[k]) == 4 && binary.BigEndian.Uint32(vals[k]) == v }
	if string(vals[unix.NFTA_SET_TABLE]) != meterTable+"\x00" || string(vals[unix.NFTA_SET_NAME]) != name+"\x00" ||
		!eq(unix.NFTA_SET_KEY_TYPE, keyType) || !eq(unix.NFTA_SET_KEY_LEN, keyLen) || !eq(unix.NFTA_SET_FLAGS, unix.NFT_SET_OBJECT) || !eq(unix.NFTA_SET_OBJ_TYPE, unix.NFT_OBJECT_COUNTER) {
		return fmt.Errorf("unexpected meter map schema")
	}
	return nil
}

func bindMeterNative(b *meterBinding) error {
	msgs, err := meterBindMessages(b)
	if err != nil {
		return err
	}
	c, err := openMeterNetlink()
	if err != nil {
		return err
	}
	defer c.Close()
	if err := validateMeterMap(c, "m4", nftables.TypeIPAddr.GetNFTMagic(), 4); err != nil {
		return err
	}
	if b.ip6 != "" {
		if err := validateMeterMap(c, "m6", nftables.TypeIP6Addr.GetNFTMagic(), 16); err != nil {
			return err
		}
	}
	sent, err := c.SendMessages(msgs)
	if err != nil {
		return err
	}
	if len(sent) != len(msgs) {
		return fmt.Errorf("short meter batch")
	}
	pending := map[uint32]bool{}
	for _, m := range sent {
		if m.Header.Flags&netlink.Acknowledge != 0 {
			pending[m.Header.Sequence] = true
		}
	}
	for len(pending) > 0 {
		replies, err := c.Receive()
		if err != nil {
			return err
		}
		if len(replies) == 0 {
			return fmt.Errorf("empty meter ACK")
		}
		for _, r := range replies {
			// Receive already checks NLMSG_ERROR. Require one successful ACK for
			// every operation; unrelated/duplicate data must not publish ownership.
			if r.Header.Type != netlink.Error || len(r.Data) < 4 || binary.NativeEndian.Uint32(r.Data[:4]) != 0 || !pending[r.Header.Sequence] {
				return fmt.Errorf("unexpected meter ACK")
			}
			delete(pending, r.Header.Sequence)
		}
	}
	return nil
}

// All fallback paths retain the same epoch/name. Never mint a second counter
// after an ambiguous ACK; nft's add (not replace/reset) is safe to replay.
func meterBindTransaction(b *meterBinding, script string) ([]byte, error) {
	if err := tryNativeMeterBind(b); err == nil {
		return nil, nil
	}
	return meterNft(strings.TrimSpace(script)+"\n", "-f", "-")
}
