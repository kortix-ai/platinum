package main

// POSIX access ACLs, the way PT_CH_UID_PER_VM (ch_pervm_uid.go) gives one VM's
// Cloud Hypervisor read access to a snapshot that several VMs restore from at
// once, without changing who owns it.
//
// The kernel keeps a file's access ACL in the system.posix_acl_access xattr
// (include/uapi/linux/posix_acl_xattr.h): a little-endian u32 version (2), then
// one {u16 tag, u16 perm, u32 id} per entry. Only the agent (root) writes these,
// always under chUIDs.mu, so a read-modify-write never races another.
//
// A named-user entry is effective only through the mask, and the kernel shows
// the mask as the mode's group bits. So the mask is recomputed on every write
// (the union of the owning group's entry and every named entry), and a chmod is
// never used on a file that may carry grants: it would rewrite the mask and take
// read away from every VM holding an entry at once.

import (
	"encoding/binary"
	"fmt"
	"os"
	"sort"
)

const (
	aclXattrName    = "system.posix_acl_access"
	aclXattrVersion = 2

	aclUserObj  = 0x01
	aclUser     = 0x02
	aclGroupObj = 0x04
	aclGroup    = 0x08
	aclMask     = 0x10
	aclOther    = 0x20

	aclUndefinedID = 0xFFFFFFFF

	aclPermR = 4
	aclPermW = 2
	aclPermX = 1
)

type aclEntry struct {
	Tag  uint16
	Perm uint16
	ID   uint32
}

type posixACL []aclEntry

// parseACL decodes a system.posix_acl_access value.
func parseACL(b []byte) (posixACL, error) {
	if len(b) < 4 || (len(b)-4)%8 != 0 {
		return nil, fmt.Errorf("acl xattr: bad length %d", len(b))
	}
	if v := binary.LittleEndian.Uint32(b); v != aclXattrVersion {
		return nil, fmt.Errorf("acl xattr: version %d, want %d", v, aclXattrVersion)
	}
	out := make(posixACL, 0, (len(b)-4)/8)
	for i := 4; i < len(b); i += 8 {
		out = append(out, aclEntry{
			Tag:  binary.LittleEndian.Uint16(b[i:]),
			Perm: binary.LittleEndian.Uint16(b[i+2:]),
			ID:   binary.LittleEndian.Uint32(b[i+4:]),
		})
	}
	return out, nil
}

// encode is the xattr value for a, which must already be normalized.
func (a posixACL) encode() []byte {
	b := make([]byte, 4+8*len(a))
	binary.LittleEndian.PutUint32(b, aclXattrVersion)
	for i, e := range a {
		o := 4 + 8*i
		binary.LittleEndian.PutUint16(b[o:], e.Tag)
		binary.LittleEndian.PutUint16(b[o+2:], e.Perm)
		binary.LittleEndian.PutUint32(b[o+4:], e.ID)
	}
	return b
}

// aclFromMode is the minimal ACL a file without an ACL xattr has: its mode.
func aclFromMode(mode os.FileMode) posixACL {
	p := uint16(mode.Perm())
	return posixACL{
		{Tag: aclUserObj, Perm: p >> 6 & 7, ID: aclUndefinedID},
		{Tag: aclGroupObj, Perm: p >> 3 & 7, ID: aclUndefinedID},
		{Tag: aclOther, Perm: p & 7, ID: aclUndefinedID},
	}
}

func (a posixACL) clone() posixACL { return append(posixACL(nil), a...) }

// base returns the perm of a USER_OBJ / GROUP_OBJ / OTHER entry.
func (a posixACL) base(tag uint16) uint16 {
	for _, e := range a {
		if e.Tag == tag {
			return e.Perm
		}
	}
	return 0
}

// withBase sets the perm of a USER_OBJ / GROUP_OBJ / OTHER entry.
func (a posixACL) withBase(tag, perm uint16) posixACL {
	out := a.clone()
	for i := range out {
		if out[i].Tag == tag {
			out[i].Perm = perm & 7
			return out.normalize()
		}
	}
	return append(out, aclEntry{Tag: tag, Perm: perm & 7, ID: aclUndefinedID}).normalize()
}

// withUser adds (or replaces) the named-user entry for uid.
func (a posixACL) withUser(uid uint32, perm uint16) posixACL {
	out := a.withoutUser(uid)
	return append(out, aclEntry{Tag: aclUser, Perm: perm & 7, ID: uid}).normalize()
}

// withoutUser removes the named-user entry for uid, if any.
func (a posixACL) withoutUser(uid uint32) posixACL {
	out := make(posixACL, 0, len(a))
	for _, e := range a {
		if e.Tag == aclUser && e.ID == uid {
			continue
		}
		out = append(out, e)
	}
	return out.normalize()
}

// users lists the uids that hold a named entry.
func (a posixACL) users() []uint32 {
	var out []uint32
	for _, e := range a {
		if e.Tag == aclUser {
			out = append(out, e.ID)
		}
	}
	return out
}

// userPerm is uid's named entry's perm, or ok=false.
func (a posixACL) userPerm(uid uint32) (uint16, bool) {
	for _, e := range a {
		if e.Tag == aclUser && e.ID == uid {
			return e.Perm, true
		}
	}
	return 0, false
}

// normalize puts a in the kernel's canonical order (USER_OBJ, USER by id,
// GROUP_OBJ, GROUP by id, MASK, OTHER) and recomputes the mask: present exactly
// when there are named entries, and the union of the group class. Without named
// entries the result is the three-entry minimal ACL, which the kernel turns back
// into plain mode bits (it removes the xattr).
func (a posixACL) normalize() posixACL {
	out := make(posixACL, 0, len(a)+1)
	named := false
	var groupClass uint16
	for _, e := range a {
		switch e.Tag {
		case aclMask:
			continue
		case aclUser, aclGroup:
			named = true
			groupClass |= e.Perm
		case aclGroupObj:
			groupClass |= e.Perm
		}
		if e.Tag != aclUser && e.Tag != aclGroup {
			e.ID = aclUndefinedID
		}
		out = append(out, e)
	}
	if named {
		out = append(out, aclEntry{Tag: aclMask, Perm: groupClass & 7, ID: aclUndefinedID})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Tag != out[j].Tag {
			return out[i].Tag < out[j].Tag
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// effectiveUserPerm is what uid gets through a named entry: entry & mask.
func (a posixACL) effectiveUserPerm(uid uint32) uint16 {
	p, ok := a.userPerm(uid)
	if !ok {
		return 0
	}
	for _, e := range a {
		if e.Tag == aclMask {
			return p & e.Perm
		}
	}
	return p
}
