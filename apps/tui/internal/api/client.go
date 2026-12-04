package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const maxBody = 2 << 20

// Error 是 daemon 返回的结构化错误。
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string {
	if e.Code == "" {
		return e.Message
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// Client 只依赖 ui.json 里的 port/token，不假定固定端口。
type Client struct {
	baseURL string
	token   string
	http    *http.Client
}

func NewClient(rt Runtime) *Client {
	return &Client{
		baseURL: fmt.Sprintf("http://127.0.0.1:%d/api/v1", rt.Port),
		token:   rt.Token,
		http:    &http.Client{Timeout: 4 * time.Second},
	}
}

func (c *Client) Overview(ctx context.Context) (Overview, error) {
	var out Overview
	err := c.get(ctx, "/overview", nil, &out)
	return out, err
}

func (c *Client) Tasks(ctx context.Context) ([]Task, error) {
	var out []Task
	err := c.get(ctx, "/tasks", nil, &out)
	return out, err
}

func (c *Client) TaskDetail(ctx context.Context, id int) (TaskDetail, error) {
	var out TaskDetail
	err := c.get(ctx, fmt.Sprintf("/tasks/%d", id), nil, &out)
	return out, err
}

func (c *Client) Logs(ctx context.Context, tail int, errorsOnly bool) (Logs, error) {
	q := url.Values{}
	q.Set("tail", fmt.Sprint(tail))
	if errorsOnly {
		q.Set("errors", "1")
	}
	var out Logs
	err := c.get(ctx, "/logs", q, &out)
	return out, err
}

func (c *Client) Config(ctx context.Context) (Config, error) {
	var out Config
	err := c.get(ctx, "/config", nil, &out)
	return out, err
}

func (c *Client) UpdateConfig(ctx context.Context, patch ConfigPatch) (ConfigUpdate, error) {
	var out ConfigUpdate
	body, err := json.Marshal(patch)
	if err != nil {
		return out, err
	}
	err = c.do(ctx, http.MethodPatch, "/config", body, &out)
	return out, err
}

func (c *Client) Theme(ctx context.Context) (ThemeResult, error) {
	var out ThemeResult
	err := c.get(ctx, "/tui-theme", nil, &out)
	return out, err
}

func (c *Client) UpdateTheme(ctx context.Context, theme string) (ThemeResult, error) {
	var out ThemeResult
	body, err := json.Marshal(map[string]string{"theme": theme})
	if err != nil {
		return out, err
	}
	err = c.do(ctx, http.MethodPatch, "/tui-theme", body, &out)
	return out, err
}

func (c *Client) StopTask(ctx context.Context, id int) (Action, error) {
	var out Action
	err := c.do(ctx, http.MethodPost, fmt.Sprintf("/tasks/%d/stop", id), nil, &out)
	return out, err
}

func (c *Client) RetryTask(ctx context.Context, id int) (Action, error) {
	var out Action
	err := c.do(ctx, http.MethodPost, fmt.Sprintf("/tasks/%d/retry", id), nil, &out)
	return out, err
}

func (c *Client) get(ctx context.Context, path string, q url.Values, out any) error {
	if q != nil {
		path += "?" + q.Encode()
	}
	return c.do(ctx, http.MethodGet, path, nil, out)
}

type envelope struct {
	Version int             `json:"version"`
	OK      bool            `json:"ok"`
	Data    json.RawMessage `json:"data"`
	Error   *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (c *Client) do(ctx context.Context, method, path string, body []byte, out any) error {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxBody))
	if err != nil {
		return err
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return fmt.Errorf("daemon 返回了无法解析的响应（HTTP %d）", resp.StatusCode)
	}
	if env.Version != 1 {
		return fmt.Errorf("daemon API 版本 %d 不兼容（TUI 需要 1），请升级或重启 daemon", env.Version)
	}
	if !env.OK {
		if env.Error != nil {
			return &Error{Status: resp.StatusCode, Code: env.Error.Code, Message: env.Error.Message}
		}
		return &Error{Status: resp.StatusCode, Message: fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	if out == nil || len(env.Data) == 0 {
		return nil
	}
	if err := json.Unmarshal(env.Data, out); err != nil {
		return fmt.Errorf("解析 %s 响应失败: %w", path, err)
	}
	return nil
}
