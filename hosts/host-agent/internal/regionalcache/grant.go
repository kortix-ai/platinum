package regionalcache

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	CacheGrantPurpose = "platinum.regional-cache.data.v1"
	maxGrantLifetime  = 60 * time.Second
	grantClockSkew    = 5 * time.Second
)

type GrantPayload struct {
	Version int    `json:"v"`
	Purpose string `json:"purpose"`
	HostID  string `json:"host_id"`
	Region  string `json:"region"`
	Issued  int64  `json:"iat"`
	Expires int64  `json:"exp"`
}

type GrantVerifier struct {
	mu         sync.RWMutex
	publicKeys map[string]ed25519.PublicKey
	region     string
	now        func() time.Time
}

var grantKeyIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)

type GrantPublicKey struct {
	KeyID     string `json:"kid"`
	PublicKey string `json:"public_key"`
}

type GrantPublicKeyRing struct {
	ActiveKeyID string           `json:"active_kid"`
	Keys        []GrantPublicKey `json:"keys"`
}

func NewGrantVerifier(publicKeys map[string][]byte, region string) (*GrantVerifier, error) {
	keys, err := validatedGrantPublicKeys(publicKeys)
	if err != nil {
		return nil, err
	}
	region = strings.TrimSpace(region)
	if region == "" || len(region) > 64 {
		return nil, errors.New("regional cache: grant region is required and must be at most 64 bytes")
	}
	return &GrantVerifier{publicKeys: keys, region: region, now: time.Now}, nil
}

func validatedGrantPublicKeys(publicKeys map[string][]byte) (map[string]ed25519.PublicKey, error) {
	if len(publicKeys) == 0 || len(publicKeys) > 5 {
		return nil, errors.New("regional cache: grant keyring must contain between 1 and 5 keys")
	}
	keys := make(map[string]ed25519.PublicKey, len(publicKeys))
	for kid, key := range publicKeys {
		if !grantKeyIDPattern.MatchString(kid) {
			return nil, errors.New("regional cache: invalid grant key id")
		}
		if len(key) != ed25519.PublicKeySize {
			return nil, errors.New("regional cache: grant public key must be 32 bytes")
		}
		keys[kid] = append(ed25519.PublicKey(nil), key...)
	}
	return keys, nil
}

func (v *GrantVerifier) ReplacePublicKeys(publicKeys map[string][]byte) error {
	keys, err := validatedGrantPublicKeys(publicKeys)
	if err != nil {
		return err
	}
	v.mu.Lock()
	v.publicKeys = keys
	v.mu.Unlock()
	return nil
}

func DecodeGrantPublicKey(raw string) ([]byte, error) {
	raw = strings.TrimSpace(raw)
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || len(b) != ed25519.PublicKeySize || base64.RawURLEncoding.EncodeToString(b) != raw {
		return nil, errors.New("grant public key must be canonical base64url for exactly 32 bytes")
	}
	return b, nil
}

func DecodeGrantPublicKeyRing(raw string) (map[string][]byte, string, error) {
	var ring GrantPublicKeyRing
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&ring); err != nil {
		return nil, "", fmt.Errorf("invalid grant public keyring: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return nil, "", errors.New("invalid grant public keyring: trailing data")
	}
	if !grantKeyIDPattern.MatchString(ring.ActiveKeyID) || len(ring.Keys) == 0 || len(ring.Keys) > 5 {
		return nil, "", errors.New("invalid grant public keyring metadata")
	}
	if ring.Keys[0].KeyID != ring.ActiveKeyID {
		return nil, "", errors.New("active grant key must be the first keyring entry")
	}
	keys := make(map[string][]byte, len(ring.Keys))
	for _, item := range ring.Keys {
		if !grantKeyIDPattern.MatchString(item.KeyID) {
			return nil, "", errors.New("invalid grant key id")
		}
		if _, exists := keys[item.KeyID]; exists {
			return nil, "", errors.New("duplicate grant key id")
		}
		key, err := DecodeGrantPublicKey(item.PublicKey)
		if err != nil {
			return nil, "", fmt.Errorf("grant key %s: %w", item.KeyID, err)
		}
		keys[item.KeyID] = key
	}
	if _, exists := keys[ring.ActiveKeyID]; !exists {
		return nil, "", errors.New("active grant key id is absent from keyring")
	}
	return keys, ring.ActiveKeyID, nil
}

func (v *GrantVerifier) Verify(token string) (GrantPayload, error) {
	var payload GrantPayload
	if len(token) > 4096 {
		return payload, errors.New("invalid cache grant format")
	}
	parts := strings.Split(token, ".")
	if len(parts) != 4 || parts[0] != "v1" || !grantKeyIDPattern.MatchString(parts[1]) {
		return payload, errors.New("invalid cache grant format")
	}
	v.mu.RLock()
	publicKey, ok := v.publicKeys[parts[1]]
	region := v.region
	nowFn := v.now
	v.mu.RUnlock()
	if !ok {
		return payload, errors.New("unknown cache grant key id")
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || base64.RawURLEncoding.EncodeToString(rawPayload) != parts[2] {
		return payload, errors.New("invalid cache grant payload")
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[3])
	if err != nil || len(sig) != ed25519.SignatureSize || base64.RawURLEncoding.EncodeToString(sig) != parts[3] {
		return payload, errors.New("invalid cache grant signature")
	}
	message := []byte(CacheGrantPurpose + "\x00" + parts[1] + "\x00" + parts[2])
	if !ed25519.Verify(publicKey, message, sig) {
		return payload, errors.New("cache grant signature verification failed")
	}
	dec := json.NewDecoder(strings.NewReader(string(rawPayload)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		return GrantPayload{}, fmt.Errorf("invalid cache grant claims: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return GrantPayload{}, errors.New("invalid cache grant claims: trailing data")
	}
	now := nowFn().Unix()
	if payload.Version != 1 || payload.Purpose != CacheGrantPurpose || payload.HostID == "" || len(payload.HostID) > 128 || payload.Region != region {
		return GrantPayload{}, errors.New("cache grant binding mismatch")
	}
	if payload.Expires <= payload.Issued || time.Duration(payload.Expires-payload.Issued)*time.Second > maxGrantLifetime {
		return GrantPayload{}, errors.New("cache grant lifetime invalid")
	}
	if payload.Issued > now+int64(grantClockSkew/time.Second) || payload.Expires <= now {
		return GrantPayload{}, errors.New("cache grant expired or not yet valid")
	}
	return payload, nil
}
