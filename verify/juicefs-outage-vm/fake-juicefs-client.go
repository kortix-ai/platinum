// Guest-only socket fixture. It is deliberately not a JuiceFS implementation.
package main

import (
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"
)

func traffic(endpoint, gate string, wg *sync.WaitGroup) {
	defer wg.Done()
	for {
		if gate != "" {
			if _, err := os.Stat(gate); err != nil {
				time.Sleep(100 * time.Millisecond)
				continue
			}
			gate = ""
		}
		conn, err := net.DialTimeout("tcp", endpoint, 250*time.Millisecond)
		if err != nil {
			time.Sleep(100 * time.Millisecond)
			continue
		}
		for {
			if _, err := conn.Write([]byte("fixture\\n")); err != nil {
				_ = conn.Close()
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}

func main() {
	if len(os.Args) != 5 {
		panic("usage: fake-juicefs-client META OBJECT UNRELATED GATE_DIR")
	}
	gate := os.Args[4]
	var wg sync.WaitGroup
	for _, target := range []struct{ endpoint, gate string }{
		{os.Args[1], ""},
		{os.Args[2], ""},
		{os.Args[1], filepath.Join(gate, "new-metadata")},
		{os.Args[2], filepath.Join(gate, "new-object")},
		{os.Args[3], filepath.Join(gate, "unrelated")},
	} {
		wg.Add(1)
		go traffic(target.endpoint, target.gate, &wg)
	}
	wg.Wait()
}
