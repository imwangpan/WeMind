package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testClient(t *testing.T, handler http.HandlerFunc) (*Client, *httptest.Server) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return &Client{baseURL: srv.URL + "/api/v1", token: "secret", http: srv.Client()}, srv
}

func TestClientOverviewAndAuth(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret" {
			t.Errorf("authorization = %q", r.Header.Get("Authorization"))
		}
		if r.URL.Path != "/api/v1/overview" {
			t.Errorf("path = %s", r.URL.Path)
		}
		_, _ = w.Write([]byte(`{"ok":true,"version":1,"data":{"version":"2.3.0","account":{"key":"k","owner":"u"},"tasks":{"total":2,"running":1}}}`))
	})
	got, err := c.Overview(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got.Version != "2.3.0" || got.Account.Key != "k" || got.Tasks.Total != 2 {
		t.Fatalf("unexpected overview: %+v", got)
	}
}

func TestClientErrorEnvelope(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"ok":false,"version":1,"error":{"code":"TASK_NOT_RETRYABLE","message":"任务不是在等继续"}}`))
	})
	_, err := c.RetryTask(context.Background(), 3)
	if err == nil {
		t.Fatal("expected error")
	}
	apiErr, ok := err.(*Error)
	if !ok || apiErr.Status != http.StatusConflict || apiErr.Code != "TASK_NOT_RETRYABLE" {
		t.Fatalf("unexpected error: %#v", err)
	}
}

func TestClientLogsQueryAndStop(t *testing.T) {
	var sawStop bool
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1/logs":
			if r.URL.Query().Get("tail") != "50" || r.URL.Query().Get("errors") != "1" {
				t.Errorf("query = %s", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{"ok":true,"version":1,"data":{"path":"daemon.log","total":2,"hits":1,"shown":["x"],"rotated":[]}}`))
		case r.URL.Path == "/api/v1/tasks/7/stop" && r.Method == http.MethodPost:
			sawStop = true
			_, _ = w.Write([]byte(`{"ok":true,"version":1,"data":{"message":"已停止"}}`))
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	})
	logs, err := c.Logs(context.Background(), 50, true)
	if err != nil {
		t.Fatal(err)
	}
	if logs.Path != "daemon.log" || len(logs.Shown) != 1 {
		t.Fatalf("unexpected logs: %+v", logs)
	}
	action, err := c.StopTask(context.Background(), 7)
	if err != nil {
		t.Fatal(err)
	}
	if !sawStop || action.Message != "已停止" {
		t.Fatalf("stop not sent or action wrong: %+v", action)
	}
}

func TestClientMalformedResponse(t *testing.T) {
	c, _ := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("not json"))
	})
	_, err := c.Config(context.Background())
	if err == nil || !strings.Contains(err.Error(), "无法解析") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestRuntimeRoundTrip(t *testing.T) {
	raw, _ := json.Marshal(Runtime{Version: 1, PID: 1, Port: 4310, Token: "t"})
	var rt Runtime
	if err := json.Unmarshal(raw, &rt); err != nil || rt.Port != 4310 {
		t.Fatalf("runtime round trip: %+v %v", rt, err)
	}
}
