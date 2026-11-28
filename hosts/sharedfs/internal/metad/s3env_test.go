package metad

import "testing"

// s3Env is a metad on a fake S3 (base store under "t/"; volRoot, when
// given, is where org stores go).
func s3Env(t *testing.T, volRoot ...string) (*tenv, *fakeS3) {
	f, url := newFakeS3(t)
	e := newEnv(t, func(c *Config) {
		c.S3Endpoint, c.S3Region, c.S3Bucket, c.S3Prefix = url, "fr-par", "bkt", "t/"
		c.S3Access, c.S3Secret = "AK", "SK"
		if len(volRoot) > 0 {
			c.VolRoot = volRoot[0]
		}
	})
	e.fake = f
	return e, f
}

// stored uploads chunk b through metad's HTTP and waits for its recipe.
func (e *tenv) stored(b []byte) string {
	putChunk(e.t, e.http, b)
	waitFor(e.t, "upload", func() bool { return e.s.chunks.pending.Load() == 0 })
	return shaHex(b)
}
