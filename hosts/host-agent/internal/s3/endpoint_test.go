package s3

import "testing"

func TestNormalizeEndpoint(t *testing.T) {
	tests := []struct {
		name          string
		raw           string
		defaultSecure bool
		wantEndpoint  string
		wantSecure    bool
		wantErr       bool
	}{
		{name: "documented https URL", raw: "https://s3.fr-par.scw.cloud", wantEndpoint: "s3.fr-par.scw.cloud", wantSecure: true},
		{name: "https URL root slash", raw: "https://s3.fr-par.scw.cloud/", wantEndpoint: "s3.fr-par.scw.cloud", wantSecure: true},
		{name: "explicit http overrides default", raw: "http://127.0.0.1:9000", defaultSecure: true, wantEndpoint: "127.0.0.1:9000", wantSecure: false},
		{name: "bare endpoint preserves secure default", raw: "127.0.0.1:9000", defaultSecure: true, wantEndpoint: "127.0.0.1:9000", wantSecure: true},
		{name: "path refused", raw: "https://s3.example.test/bucket", wantErr: true},
		{name: "query refused", raw: "https://s3.example.test?bucket=x", wantErr: true},
		{name: "userinfo refused", raw: "https://key:secret@s3.example.test", wantErr: true},
		{name: "unsupported scheme refused", raw: "ftp://s3.example.test", wantErr: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			endpoint, secure, err := normalizeEndpoint(tt.raw, tt.defaultSecure)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("normalizeEndpoint(%q) unexpectedly succeeded", tt.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("normalizeEndpoint(%q): %v", tt.raw, err)
			}
			if endpoint != tt.wantEndpoint || secure != tt.wantSecure {
				t.Fatalf("got endpoint=%q secure=%v, want endpoint=%q secure=%v", endpoint, secure, tt.wantEndpoint, tt.wantSecure)
			}
		})
	}
}
