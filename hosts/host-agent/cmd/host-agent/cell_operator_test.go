package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The token is derived, so a restarted agent reaches the cells it left running;
// it is per sandbox, so one cell's token opens no other node; and it is not any
// of the storage keys derived from the same host secret.
func TestCellOperatorTokenIsStablePerSandboxAndDistinct(t *testing.T) {
	withCellRecoveryHost(t)
	a1, err := cellOperatorToken("sbx_A")
	if err != nil {
		t.Fatal(err)
	}
	// THE RESTART: the secret is re-read from disk, as a fresh process would.
	cellS3SecretMu.Lock()
	cellS3SecretOnce = nil
	cellS3SecretMu.Unlock()
	a2, _ := cellOperatorToken("sbx_A")
	if a1 != a2 || len(a1) != 64 {
		t.Fatalf("token not stable across a restart: %q vs %q", a1, a2)
	}
	b, _ := cellOperatorToken("sbx_B")
	if b == a1 {
		t.Fatal("two sandboxes share an operator token")
	}
	ak, sk, _ := deriveCellS3Credential("sbx_A")
	if strings.Contains(a1, ak) || strings.EqualFold(a1, sk) {
		t.Fatal("the operator token equals a storage key derived from the same secret")
	}
	if _, err := cellOperatorToken(""); err == nil {
		t.Fatal("no sandbox, no token")
	}
}

// Every cell boots with it, and a spawn that could not derive it is refused:
// a patched celld without the variable serves its operator API to anyone.
func TestCellGuestEnvCarriesTheOperatorToken(t *testing.T) {
	resetCellS3(t)
	withCellRecoveryHost(t)
	env, err := prepareCellStorage("sbx_tok", "org_1", "shop")
	if err != nil {
		t.Fatal(err)
	}
	want, _ := cellOperatorToken("sbx_tok")
	if env["CELLD_OPERATOR_TOKEN"] != want || want == "" {
		t.Fatalf("CELLD_OPERATOR_TOKEN = %q, want the derived token", env["CELLD_OPERATOR_TOKEN"])
	}
}

// The host's /state poll presents the cell's own token; without it a patched
// celld answers 401 and the admin Workers page goes dark.
func TestReadCellStateSendsTheCellsOperatorToken(t *testing.T) {
	withCellRecoveryHost(t)
	want, _ := cellOperatorToken("sbx_state")
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("Authorization")
		if r.URL.Path != "/state" || got != "Bearer "+want {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"owned_cells":2,"residents":["Counter:a"]}`))
	}))
	defer srv.Close()
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	old := cellStatePort
	cellStatePort = port
	t.Cleanup(func() { cellStatePort = old })

	s, err := readCellState("sbx_state", host)
	if err != nil {
		t.Fatalf("readCellState: %v (sent %q)", err, got)
	}
	if s["owned"] != 2 || s["residents"] != 1 {
		t.Fatalf("summary: %+v", s)
	}
	// Another cell's token is not this cell's.
	if _, err := readCellState("sbx_other", host); err == nil || !strings.Contains(err.Error(), "401") {
		t.Fatalf("a different sandbox's token was accepted: %v", err)
	}
}
