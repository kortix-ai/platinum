// Deployed by verify/giga/checks_apps_railpack.py.
package main

import (
	"fmt"
	"net/http"
	"os"
	"runtime"

	"github.com/go-chi/chi/v5"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	r := chi.NewRouter()
	r.Get("/", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprintf(w, "railpack-fixture go %s\n", runtime.Version()) })
	if err := http.ListenAndServe(":"+port, r); err != nil {
		panic(err)
	}
}
