package metad

import "encoding/binary"

// Short volume ids. Every key of a volume starts with its prefix; with the
// volume NAME in it that prefix was (prefix, name), ~30 bytes on every one of
// a volume's tens of millions of keys: a third of all metadata bytes. A
// volume created now gets a small integer id, recorded once in a registry
// row (prefix-vid, name) → id, and its keys start with (prefix, id): ~8
// bytes. The tuple types differ (string vs integer), so id-keyed and
// name-keyed volumes never share a key range. A volume that already exists
// under its name keeps its name prefix (no migration); the registry row is
// only ever written when the volume does not yet exist under either form.

func vidRegKey(prefix, vol string) []byte { return pack(prefix+"-vid", vol) }
func vidCounterKey(prefix string) []byte  { return pack(prefix + "-vid") }

func idKeys(prefix string, id uint64) *keys { return &keys{p: pack(prefix, id)} }

// volKeysTx resolves a volume's key prefix inside tx. create: when the
// volume exists in neither form, register a new id (in this txn) and return
// its keys. Without create a missing volume returns errNoVolume.
func volKeysTx(tx Tx, prefix, vol string, create bool) (*keys, error) {
	if b := must(tx.Get(vidRegKey(prefix, vol))); len(b) == 8 {
		return idKeys(prefix, binary.BigEndian.Uint64(b)), nil
	}
	legacy := newKeys(prefix, vol)
	if must(tx.Get(legacy.vol())) != nil {
		return legacy, nil
	}
	if !create {
		return nil, errNoVolume
	}
	if must(tx.Get(dropKey(prefix, vol))) != nil {
		return nil, errVolumeDropped // deleted: its name is never registered again (drop.go)
	}
	var n uint64
	if b := must(tx.Get(vidCounterKey(prefix))); len(b) == 8 {
		n = binary.BigEndian.Uint64(b)
	}
	n++
	nb := binary.BigEndian.AppendUint64(nil, n)
	tx.Set(vidCounterKey(prefix), nb)
	tx.Set(vidRegKey(prefix, vol), nb)
	return idKeys(prefix, n), nil
}

// volKeys resolves (and with create, registers) a volume's key prefix.
func volKeys(kv KV, prefix, vol string, create bool) (*keys, error) {
	if create {
		r, _, _, err := kv.Update(func(tx Tx) (any, error) { return volKeysTx(tx, prefix, vol, true) })
		if err != nil {
			return nil, err
		}
		return r.(*keys), nil
	}
	r, err := kv.Read(func(tx Tx) (any, error) { return volKeysTx(tx, prefix, vol, false) })
	if err != nil {
		return nil, err
	}
	return r.(*keys), nil
}

// existingKeys: the volume's keys, or its legacy name keys when it does not
// exist (callers that tolerate a missing volume: wipe, stats).
func existingKeys(kv KV, prefix, vol string) *keys {
	if k, err := volKeys(kv, prefix, vol, false); err == nil {
		return k
	}
	return newKeys(prefix, vol)
}
