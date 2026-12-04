package ui

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"

	"github.com/imwangpan/WeMind/apps/tui/internal/api"
)

func TestRefreshCmdBuildsSnapshot(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" {
			t.Errorf("authorization = %q", r.Header.Get("Authorization"))
		}
		switch r.URL.Path {
		case "/api/v1/overview":
			_, _ = w.Write([]byte(`{"ok":true,"version":1,"data":{"version":"2.3.0","daemon":{"pid":9,"uptimeMs":1000},"tasks":{"total":1,"running":1}}}`))
		case "/api/v1/tasks":
			_, _ = w.Write([]byte(`{"ok":true,"version":1,"data":[{"id":5,"agent":"claude","status":"running","statusLabel":"运行中","turns":1,"startedAt":1,"durationMs":2,"summary":"x"}]}`))
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())
	acc := api.Account{Key: "a", Label: "A", HasRuntime: true, Runtime: api.Runtime{Port: port, Token: "tok"}}
	msg, ok := refreshCmd([]api.Account{acc})().(refreshMsg)
	if !ok {
		t.Fatal("wrong message type")
	}
	if msg.snap.Overviews["a"].Version != "2.3.0" || len(msg.snap.Tasks["a"]) != 1 {
		t.Fatalf("snapshot = %+v", msg.snap)
	}
}

func TestRefreshCmdOfflineAccount(t *testing.T) {
	acc := api.Account{Key: "a", Label: "A", DiscoveryErr: "没有 ui.json"}
	msg := refreshCmd([]api.Account{acc})().(refreshMsg)
	if msg.snap.Errors["a"] != "没有 ui.json" {
		t.Fatalf("errors = %+v", msg.snap.Errors)
	}
}
