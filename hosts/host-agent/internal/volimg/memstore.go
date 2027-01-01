package volimg

import (
	"context"
	"errors"
	"sync"
)

// MemStore is an in-memory BlockStore for tests and local tools. It keeps
// the same namespaces and fallbacks as S3Store, minus the timing rules.
type MemStore struct {
	mu   sync.Mutex
	objs map[string][]byte
	Puts int
}

func NewMemStore() *MemStore { return &MemStore{objs: map[string][]byte{}} }

func (m *MemStore) get(key string) ([]byte, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.objs[key]
	return b, ok
}

func (m *MemStore) set(key string, b []byte) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objs[key] = append([]byte(nil), b...)
	m.Puts++
}

func (m *MemStore) getObj(kind Kind, org, sha string) ([]byte, error) {
	for _, k := range []string{ObjectKey(org, kind, sha), TrashKey(org, kind, sha), ObjectKey(PlatformOrg, kind, sha), TrashKey(PlatformOrg, kind, sha)} {
		if b, ok := m.get(k); ok {
			return b, nil
		}
	}
	return nil, ErrNotFound
}

func (m *MemStore) putObj(kind Kind, org string, raw []byte) (string, bool) {
	sha := Sum(raw).String()
	if _, ok := m.get(ObjectKey(org, kind, sha)); ok {
		return sha, false
	}
	m.set(ObjectKey(org, kind, sha), raw)
	return sha, true
}

func (m *MemStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	b, err := m.getObj(KindBlocks, org, sha)
	if errors.Is(err, ErrNotFound) {
		return assembleBlock(ctx, m, org, sha)
	}
	return b, err
}

func (m *MemStore) Put(_ context.Context, org string, raw []byte) (string, bool, error) {
	if IsZero(raw) {
		return "", false, nil
	}
	sha, up := m.putObj(KindBlocks, org, raw)
	return sha, up, nil
}

func (m *MemStore) Has(_ context.Context, org, sha string) (bool, error) {
	_, ok := m.get(ObjectKey(org, KindBlocks, sha))
	return ok, nil
}

func (m *MemStore) GetMeta(_ context.Context, kind Kind, org, sha string) ([]byte, error) {
	return m.getObj(kind, org, sha)
}

func (m *MemStore) PutMeta(_ context.Context, kind Kind, org string, raw []byte) (string, bool, error) {
	sha, up := m.putObj(kind, org, raw)
	return sha, up, nil
}

func (m *MemStore) Claim(_ context.Context, org, sha string) error {
	b, err := m.getObj(KindBlocks, org, sha)
	if err != nil {
		return err
	}
	if _, ok := m.get(ObjectKey(org, KindBlocks, sha)); !ok {
		m.set(ObjectKey(org, KindBlocks, sha), b)
	}
	return nil
}

func (m *MemStore) GetFile(_ context.Context, key string) ([]byte, error) {
	if b, ok := m.get("file:" + key); ok {
		return b, nil
	}
	return nil, ErrNotFound
}

func (m *MemStore) PutFile(_ context.Context, key string, body []byte) error {
	m.set("file:"+key, body)
	return nil
}

// BlockLen reports the raw length of the org's block sha (ok=false: absent).
func (m *MemStore) BlockLen(_ context.Context, org, sha string) (int64, bool, error) {
	b, ok := m.get(ObjectKey(org, KindBlocks, sha))
	return int64(len(b)), ok, nil
}
