package regionalcache

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
)

// A volume block is readable only under the key of the org that wrote it, and
// the node refuses a frame whose body does not match what the key names.
func TestVolFrameBindsOrgAndContent(t *testing.T) {
	raw := bytes.Repeat([]byte("v"), 4096)
	sum := sha256.Sum256(raw)
	sha := hex.EncodeToString(sum[:])
	verify := func(want string, env []byte) error {
		got := sha256.Sum256(env)
		if hex.EncodeToString(got[:]) != want {
			return errors.New("content mismatch")
		}
		return nil
	}
	frame, err := EncodeVolFrame("org_a", sha, raw)
	if err != nil {
		t.Fatal(err)
	}
	if VolKey("org_a", sha) == VolKey("org_b", sha) {
		t.Fatal("two orgs share a key")
	}
	if handled, err := VerifyVolFrame(VolKey("org_a", sha), frame, verify); !handled || err != nil {
		t.Fatalf("own key: handled=%v err=%v", handled, err)
	}
	if handled, _ := VerifyVolFrame(VolKey("org_b", sha), frame, verify); handled {
		t.Fatal("frame accepted under another org's key")
	}
	bad := append([]byte(nil), frame...)
	bad[len(bad)-1] ^= 1
	if handled, err := VerifyVolFrame(VolKey("org_a", sha), bad, verify); !handled || err == nil {
		t.Fatalf("tampered body: handled=%v err=%v", handled, err)
	}
	if handled, _ := VerifyVolFrame(sha, raw, verify); handled {
		t.Fatal("a template chunk was treated as a volume frame")
	}
}
