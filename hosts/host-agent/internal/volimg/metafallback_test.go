package volimg

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"testing"
)

// A commit acknowledged with its metadata inline is readable before the
// metadata reaches S3: the store asks the control plane (for the volume the
// read names), and takes only bytes that hash to what was asked for.
func TestMetaFallback(t *testing.T) {
	st, fake := newFakeStore(t)
	ctx := context.Background()
	page := []byte("PTVP an index page only the control plane holds")
	img := []byte(`{"v":1}`)
	good := map[string][]byte{"idx/" + Sum(page).String(): page, "image/" + Sum(img).String(): img}
	var asked []string
	st.SetMetaFallback(func(ctx context.Context, kind, org, sha string) ([]byte, error) {
		asked = append(asked, kind+" "+VolumeOf(ctx))
		if kind == "maps" {
			return []byte("not the bytes asked for"), nil
		}
		if b, ok := good[kind+"/"+sha]; ok {
			return b, nil
		}
		return nil, errors.New("not held")
	})
	vctx := WithVolume(ctx, "vol_a")
	got, err := st.GetMeta(vctx, KindIdx, "org", Sum(page).String())
	if err != nil || !bytes.Equal(got, page) {
		t.Fatalf("page through the fallback: %v", err)
	}
	if _, err := st.GetMeta(vctx, KindMaps, "org", Sum([]byte("segment")).String()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a fallback body that does not hash to its sha was taken: %v", err)
	}
	b, err := GetFileSha(vctx, st, "org/vol_a/commits/vc_1/image.json", "image", "org", Sum(img).String())
	if err != nil || !bytes.Equal(b, img) {
		t.Fatalf("image.json through the fallback: %v", err)
	}
	if asked[0] != "idx vol_a" {
		t.Fatalf("the fallback did not get the volume: %v", asked)
	}
	// Once S3 has the object, S3 answers.
	fake.mu.Lock()
	fake.objs["vol/org/vol_a/commits/vc_2/image.json"] = []byte("s3 copy")
	fake.mu.Unlock()
	if b, err := GetFileSha(vctx, st, "org/vol_a/commits/vc_2/image.json", "image", "org", Sum(img).String()); err != nil || string(b) != "s3 copy" {
		t.Fatalf("S3 first: %q %v", b, err)
	}
	if !errors.Is(ErrNotFound, fs.ErrNotExist) {
		t.Fatal("ErrNotFound must be an fs.ErrNotExist")
	}
}
