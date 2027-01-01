package main

import (
	"errors"
	"time"

	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

// Never infer absence from an in-memory policy registry: a previous agent may
// have left rules behind. Only ENOENT from this exact kernel GETCHAIN allows
// cleanup to skip nft. Each probe owns its socket and is bounded; an unavailable
// or ambiguous kernel response falls through to the original cleanup path.
var tryEgressChainAbsent = egressChainAbsentNative
var newEgressProbeConn = func() (*netlink.Conn, error) {
	return netlink.Dial(unix.NETLINK_NETFILTER, nil)
}

func egressChainAbsentNative(chain string) bool {
	conn, err := newEgressProbeConn()
	if err != nil {
		return false
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		return false
	}
	return egressChainAbsentOn(conn, chain)
}

func egressChainAbsentOn(conn *netlink.Conn, chain string) bool {
	attrs, err := netlink.MarshalAttributes([]netlink.Attribute{
		{Type: unix.NFTA_CHAIN_TABLE, Data: []byte("platinum_filter\x00")},
		{Type: unix.NFTA_CHAIN_NAME, Data: []byte(chain + "\x00")},
	})
	if err != nil {
		return false
	}
	_, err = conn.Execute(netlink.Message{
		Header: netlink.Header{
			Type:  netlink.HeaderType(unix.NFNL_SUBSYS_NFTABLES<<8 | unix.NFT_MSG_GETCHAIN),
			Flags: netlink.Request,
		},
		// nfgenmsg: inet family, nfnetlink version zero, resource id zero.
		Data: append([]byte{unix.NFPROTO_INET, 0, 0, 0}, attrs...),
	})
	return errors.Is(err, unix.ENOENT)
}
