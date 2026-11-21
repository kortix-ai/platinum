package hostd

import (
	"bytes"
	"container/list"
	"encoding/json"
	"io"
	"net/http"
	"time"
)

type listElem = list.Element

var httpc = &http.Client{Timeout: 10 * time.Second}

func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }

func newReq(method, url string, body []byte) (*http.Request, error) {
	return http.NewRequest(method, url, bytes.NewReader(body))
}

func get(url string) ([]byte, int) {
	resp, err := httpc.Get(url)
	if err != nil {
		return nil, 0
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return b, resp.StatusCode
}
