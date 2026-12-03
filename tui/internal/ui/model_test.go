package ui

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"

	"github.com/imwangpan/WeMind/tui/internal/api"
)

func press(s string) tea.KeyPressMsg {
	var k tea.Key
	if s != "" {
		k.Code = rune(s[0])
		k.Text = s
	}
	return tea.KeyPressMsg(k)
}

func testModel() Model {
	accA := api.Account{Key: "a", Label: "工作", HasRuntime: true, Runtime: api.Runtime{Port: 4311, Token: "a"}}
	accB := api.Account{Key: "b", Label: "生活", HasRuntime: true, Runtime: api.Runtime{Port: 4312, Token: "b"}}
	m := New([]api.Account{accA, accB}, "test")
	m.width, m.height = 100, 30
	m.snap = snapshot{
		Overviews: map[string]api.Overview{
			"a": {Version: "2.3.0", Daemon: struct {
				PID       int    `json:"pid"`
				UptimeMS  int64  `json:"uptimeMs"`
				StartedAt string `json:"startedAt"`
			}{PID: 100, UptimeMS: 65_000}, Tasks: struct {
				Total       int `json:"total"`
				Pending     int `json:"pending"`
				Running     int `json:"running"`
				Waiting     int `json:"waiting"`
				Interrupted int `json:"interrupted"`
			}{Total: 2, Running: 1}},
		},
		Tasks: map[string][]api.Task{
			"a": {{ID: 7, Agent: "claude", Status: "running", StatusLabel: "运行中", Turns: 2, StartedAt: 1000, DurationMS: 12_000, Summary: "修复登录超时"}},
			"b": {{ID: 3, Agent: "codex", Status: "interrupted", StatusLabel: "待继续", Turns: 1, StartedAt: 900, DurationMS: 5_000, Summary: "整理文档"}},
		},
		Errors: map[string]string{},
	}
	m.rebuildTasks()
	return m
}

func TestOverviewShowsAccounts(t *testing.T) {
	m := testModel()
	out := m.render()
	for _, want := range []string{"WeMind TUI", "工作", "生活", "运行"} {
		if !strings.Contains(out, want) {
			t.Fatalf("view missing %q:\n%s", want, out)
		}
	}
}

func TestTasksAreAggregatedAndFiltered(t *testing.T) {
	m := testModel()
	if len(m.tasks) != 2 {
		t.Fatalf("tasks = %d", len(m.tasks))
	}
	m.filter = "codex"
	m.rebuildTasks()
	if len(m.tasks) != 1 || m.tasks[0].Account.Key != "b" {
		t.Fatalf("filter result = %+v", m.tasks)
	}
}

func TestConfirmStopAndCancel(t *testing.T) {
	m := testModel()
	m.screen = ScreenTasks
	m.detail = &api.TaskDetail{Task: api.Task{ID: 7, Status: "running", StatusLabel: "运行中", Summary: "修复登录超时"}}
	m.detailAccount = m.accounts[0]

	updated, _ := m.Update(press("s"))
	m = updated.(Model)
	if m.confirm == nil || m.confirm.Kind != "stop" || m.confirm.ID != 7 {
		t.Fatalf("confirm = %+v", m.confirm)
	}
	updated, _ = m.Update(press("n"))
	m = updated.(Model)
	if m.confirm != nil {
		t.Fatalf("confirm should be cleared: %+v", m.confirm)
	}
}

func TestNarrowViewWithCJK(t *testing.T) {
	m := testModel()
	m.width, m.height = 40, 20
	out := m.render()
	if !strings.Contains(out, "工作") {
		t.Fatalf("narrow view missing account:\n%s", out)
	}
}

func TestFilterModeCapturesText(t *testing.T) {
	m := testModel()
	m.screen = ScreenTasks
	updated, _ := m.Update(press("/"))
	m = updated.(Model)
	if !m.filterMode {
		t.Fatal("filter mode should be on")
	}
	updated, _ = m.Update(press("c"))
	m = updated.(Model)
	if m.filter != "c" {
		t.Fatalf("filter = %q", m.filter)
	}
	updated, _ = m.Update(tea.KeyPressMsg(tea.Key{Code: tea.KeyBackspace}))
	m = updated.(Model)
	if m.filter != "" || !m.filterMode {
		t.Fatalf("backspace: filter=%q mode=%v", m.filter, m.filterMode)
	}
}
