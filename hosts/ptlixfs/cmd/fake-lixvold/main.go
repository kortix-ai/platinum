// Command fake-lixvold runs the in-memory stand-in daemon on a fixed address.
//
// It is a TEST FIXTURE. It implements the shape of the lixvold protocol and
// the limits of the Lix model, but it is not Lix and it has no durability: all
// state is in memory and is lost when the process exits. It exists so that
// test/posix-acceptance.sh can exercise a real ptlixfs mount before the real
// daemon is available.
package main

import (
	"flag"
	"log"
	"net/http"
	"os"
	"strings"

	"github.com/kortix-ai/platinum/hosts/ptlixfs/testsupport/fakelixvold"
)

func main() {
	addr := flag.String("addr", "127.0.0.1:3094", "listen address")
	tokenFile := flag.String("token-file", "", "file holding the bearer token this fake will accept")
	org := flag.String("org", "org_test", "org id")
	volume := flag.String("volume", "vol_test", "volume id")
	quotaBytes := flag.Int64("quota-bytes", 0, "size reported by GET /volumes/:id (0 = unset)")
	quotaInodes := flag.Int64("quota-inodes", 0, "inode quota reported by GET /volumes/:id (0 = unset)")
	flag.Parse()

	if *tokenFile == "" {
		log.Fatal("-token-file is required")
	}
	b, err := os.ReadFile(*tokenFile)
	if err != nil {
		log.Fatalf("token: %v", err)
	}
	srv := fakelixvold.NewHandler(strings.TrimSpace(string(b)), *org, *volume)
	srv.SetQuota(*quotaBytes, *quotaInodes)

	log.Printf("fake-lixvold (NOT LIX, in-memory, no durability) on %s org=%s volume=%s", *addr, *org, *volume)
	if err := http.ListenAndServe(*addr, srv); err != nil {
		log.Fatal(err)
	}
}
