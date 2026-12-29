package ui

import (
	"image/color"

	"github.com/charmbracelet/x/ansi"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mattn/go-runewidth"

	"github.com/imwangpan/WeMind/apps/tui/internal/api"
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
				OnComputer  int `json:"on_computer"`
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
	for _, want := range []string{"@wemind/cli 控制台", "工作", "生活", "运行"} {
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
	m.width, m.height = 80, 24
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

func TestArrowAndMouseSwitchScreens(t *testing.T) {
	m := testModel()
	m.width = 100
	updated, _ := m.Update(tea.KeyPressMsg(tea.Key{Code: tea.KeyRight}))
	m = updated.(Model)
	if m.screen != ScreenTasks {
		t.Fatalf("right arrow screen = %v", m.screen)
	}
	hits := navHits(100)
	updated, _ = m.Update(tea.MouseClickMsg{X: hits[2].start + 1, Y: m.navRow(), Button: tea.MouseLeft})
	m = updated.(Model)
	if m.screen != ScreenConfig {
		t.Fatalf("mouse screen = %v", m.screen)
	}
}

func TestPaletteFiltersAndRuns(t *testing.T) {
	m := testModel()
	updated, _ := m.Update(tea.KeyPressMsg(tea.Key{Code: 'p', Mod: tea.ModCtrl}))
	m = updated.(Model)
	if !m.paletteOpen {
		t.Fatal("palette should open")
	}
	for _, r := range "日志" {
		updated, _ = m.Update(tea.KeyPressMsg(tea.Key{Code: r, Text: string(r)}))
		m = updated.(Model)
	}
	items := m.filteredPalette()
	if len(items) == 0 || items[0].label != "日志" {
		t.Fatalf("filtered = %+v", items)
	}
	updated, _ = m.Update(tea.KeyPressMsg(tea.Key{Code: tea.KeyEnter}))
	m = updated.(Model)
	if m.screen != ScreenLogs || m.paletteOpen {
		t.Fatalf("screen=%v palette=%v", m.screen, m.paletteOpen)
	}
}

func TestConfigEnumToggle(t *testing.T) {
	m := testModel()
	m.screen = ScreenConfig
	m.config = &api.Config{HomeMode: "direct", WeChat: struct {
		ReplyStyle *string `json:"replyStyle"`
		Delegation string  `json:"delegation"`
	}{Delegation: "auto"}}
	m.configIx = 4
	updated, _ := m.Update(press("enter"))
	m = updated.(Model)
	if m.config == nil || m.config.WeChat.Delegation != "auto" {
		t.Fatalf("config = %+v", m.config)
	}
}

func TestCopyModeReleasedMouse(t *testing.T) {
	m := testModel()
	updated, _ := m.Update(press("v"))
	m = updated.(Model)
	if !m.copyMode {
		t.Fatal("copy mode should be on")
	}
	if m.View().MouseMode != tea.MouseModeNone {
		t.Fatal("copy mode must release mouse capture")
	}
}

func TestTaskChipClickFilters(t *testing.T) {
	m := testModel()
	m.screen = ScreenTasks
	first := " 全部 2 "
	x := runewidth.StringWidth(first) + 1
	updated, _ := m.Update(tea.MouseClickMsg{X: x + 1, Y: m.taskChipsRow(), Button: tea.MouseLeft})
	m = updated.(Model)
	if m.statusFilter != "running" {
		t.Fatalf("statusFilter = %q", m.statusFilter)
	}
	if len(m.tasks) != 1 || m.tasks[0].Task.ID != 7 {
		t.Fatalf("filtered tasks = %+v", m.tasks)
	}
}

func TestConfigAgentPicker(t *testing.T) {
	m := testModel()
	m.screen = ScreenConfig
	m.config = &api.Config{Agents: []string{"codex", "pi"}}
	m.configAccount = m.accounts[0]
	m.config.Brain.Agent = strPtr("pi")
	m.configIx = 0
	updated, _ := m.Update(press("enter"))
	m = updated.(Model)
	if !m.configPicker {
		t.Fatal("agent field should open picker")
	}
	if len(m.configPickerValues) < 2 {
		t.Fatalf("picker values = %+v", m.configPickerValues)
	}
}

func strPtr(s string) *string { return &s }

func TestConfigPickerOverlayKeepsConfig(t *testing.T) {
	m := testModel()
	m.width, m.height = 120, 36
	m.screen = ScreenConfig
	m.config = &api.Config{Agents: []string{"codex", "pi"}}
	m.configAccount = m.accounts[0]
	m.configPicker = true
	m.configPickerValues = []string{"auto", "codex", "pi"}
	m.configPickerTitle = "agent"
	out := m.render()
	for _, want := range []string{"配置", "选择 agent", "codex"} {
		if !strings.Contains(out, want) {
			t.Fatalf("picker overlay missing %q", want)
		}
	}
}

func TestLogsRefreshKeepsScrollPosition(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "2026-12-03T12:00:00Z INFO line"
	}
	m.logs = &api.Logs{Shown: lines, Total: len(lines)}
	m.logsIx = 10
	more := make([]string, 110)
	copy(more, lines)
	updated, _ := m.Update(logsMsg{account: m.accounts[0], logs: api.Logs{Shown: more, Total: len(more)}})
	m = updated.(Model)
	if m.logsIx != 10 {
		t.Fatalf("logsIx = %d, want 10", m.logsIx)
	}
}

func TestFillLinePaintsFullWidth(t *testing.T) {
	th := NewTheme(true)
	out := fillLine(th.fg(th.Accent).Render("hello")+"\x1b[0m", 20, th.Bg, th)
	if lipgloss.Width(out) != 20 {
		t.Fatalf("width = %d", lipgloss.Width(out))
	}
	if strings.Count(out, "\x1b[48;") < 2 {
		t.Fatalf("background not re-applied after reset: %q", out)
	}
}

func TestLogSelectionDragAutoScrollAndCopy(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "2026-12-03T12:00:00Z INFO line"
	}
	m.logs = &api.Logs{Shown: lines, Total: len(lines)}
	m.logsIx = 0

	updated, _ := m.Update(tea.MouseClickMsg{X: 0, Y: m.logsContentTop(), Button: tea.MouseLeft})
	m = updated.(Model)
	if !m.selActive || !m.selDragging || m.selStart != 0 {
		t.Fatalf("selection should start at first line: active=%v dragging=%v start=%d", m.selActive, m.selDragging, m.selStart)
	}
	updated, _ = m.Update(tea.MouseMotionMsg{X: 99, Y: m.logsContentTop() + m.logsPageSize() - 1})
	m = updated.(Model)
	if !m.selMoved || m.selAutoDir != 1 {
		t.Fatalf("drag to bottom should start auto-scroll: moved=%v dir=%d", m.selMoved, m.selAutoDir)
	}
	before := m.logsIx
	updated, _ = m.Update(selectionScrollMsg{})
	m = updated.(Model)
	if m.logsIx <= before {
		t.Fatalf("auto-scroll did not move: %d -> %d", before, m.logsIx)
	}
	if m.selEnd < m.selStart {
		t.Fatalf("selection end = %d, start = %d", m.selEnd, m.selStart)
	}

	var copied string
	old := clipboardWrite
	clipboardWrite = func(text string) error { copied = text; return nil }
	defer func() { clipboardWrite = old }()
	msg := m.copyLogSelection()()
	cm, ok := msg.(clipboardMsg)
	if !ok || cm.err != nil {
		t.Fatalf("copy msg = %#v", msg)
	}
	if cm.lines < 1 || !strings.Contains(copied, "line") {
		t.Fatalf("copied lines=%d text=%q", cm.lines, copied)
	}
	updated, _ = m.Update(tea.MouseReleaseMsg{})
	m = updated.(Model)
	if m.selDragging {
		t.Fatal("release should stop dragging")
	}
}

func TestScrollbarDragAnimates(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "2026-12-03T12:00:00Z INFO line"
	}
	m.logs = &api.Logs{Shown: lines, Total: len(lines)}
	m.logsIx = 0
	m.scrollDragging = true
	updated, _ := m.Update(tea.MouseMotionMsg{X: 99, Y: m.logsContentTop() + m.logsPageSize() - 1})
	m = updated.(Model)
	if m.logsIx != 0 {
		t.Fatalf("motion moved logsIx immediately to %d", m.logsIx)
	}
	if m.scrollTarget != m.maxLogsIx() {
		t.Fatalf("target = %d, want %d", m.scrollTarget, m.maxLogsIx())
	}
	updated, _ = m.Update(scrollAnimMsg{})
	m = updated.(Model)
	if m.logsIx == 0 || m.logsIx >= m.maxLogsIx() {
		t.Fatalf("animation should move partway, got %d / %d", m.logsIx, m.maxLogsIx())
	}
}

func TestScrollbarClickDoesNotJump(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = "2026-12-03T12:00:00Z INFO line"
	}
	m.logs = &api.Logs{Shown: lines, Total: len(lines)}
	m.logsIx = 50
	updated, _ := m.Update(tea.MouseClickMsg{X: 99, Y: m.logsContentTop() + 10, Button: tea.MouseLeft})
	m = updated.(Model)
	if m.logsIx != 50 {
		t.Fatalf("click jumped logsIx to %d, want 50", m.logsIx)
	}
	if !m.scrollDragging {
		t.Fatal("click should start dragging")
	}
}

func TestCopySelectionByColumn(t *testing.T) {
	m := testModel()
	m.width, m.height = 120, 36
	m.screen = ScreenLogs
	raw := "2026-12-03T12:00:00Z INFO hello world"
	m.logs = &api.Logs{Shown: []string{raw}, Total: 1}
	row := m.logPlainRows(raw)[0]
	from := strings.Index(row, "hello")
	if from < 0 {
		t.Fatalf("row missing hello: %q", row)
	}
	m.selActive = true
	m.selStart, m.selStartRow, m.selStartCol = 0, 0, from
	m.selEnd, m.selEndRow, m.selEndCol = 0, 0, from+4
	text, lines := m.copySelectionText()
	if lines != 1 || text != "hello" {
		t.Fatalf("copied %q in %d lines, want hello", text, lines)
	}
}

func TestSelectedLogLineFillsWidth(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	m.logs = &api.Logs{Shown: []string{"2026-12-03T12:00:00Z INFO line"}, Total: 1}
	m.selActive = true
	m.selStart, m.selStartRow, m.selStartCol = 0, 0, 0
	m.selEnd, m.selEndRow, m.selEndCol = 0, 0, m.width-3
	lines := m.renderLogs(m.width, m.height)
	for _, line := range lines {
		if strings.Contains(ansi.Strip(line), "line") {
			if got := ansi.StringWidth(line); got != m.width {
				t.Fatalf("selected log line width = %d, want %d (body + scrollbar)", got, m.width)
			}
			return
		}
	}
	t.Fatal("selected log line not found")
}

func TestSelectedLogLinePaintsSelectionAcrossWidth(t *testing.T) {
	m := testModel()
	m.width, m.height = 100, 36
	m.screen = ScreenLogs
	m.logs = &api.Logs{Shown: []string{"2026-12-03T12:00:00Z INFO line"}, Total: 1}
	m.selActive = true
	m.selStart, m.selStartRow, m.selStartCol = 0, 0, 0
	m.selEnd, m.selEndRow, m.selEndCol = 0, 0, m.width-3
	lines := m.renderLogs(m.width, m.height)
	probe := m.theme.plain().Background(m.theme.Selected).Render("X")
	prefix := strings.SplitN(probe, "X", 2)[0]
	if prefix == "" {
		t.Fatal("empty selection background sequence")
	}
	for _, line := range lines {
		if strings.Contains(ansi.Strip(line), "line") {
			if got := strings.Count(line, prefix); got < 2 {
				t.Fatalf("selected line has %d selection backgrounds, want >=2 (text + trailing spaces): %q", got, line)
			}
			return
		}
	}
	t.Fatal("selected log line not found")
}

func TestStatusWrapsLongError(t *testing.T) {
	m := testModel()
	m.width, m.height = 80, 24
	m.statusErr = true
	m.status = "保存主题失败：" + strings.Repeat("这是一个很长的错误信息，", 20)
	lines := strings.Split(m.render(), "\n")
	if len(lines) != 24 {
		t.Fatalf("lines = %d", len(lines))
	}
	found := 0
	for _, line := range lines {
		if strings.Contains(line, "错误信息") {
			found++
		}
	}
	if found < 2 {
		t.Fatalf("error should wrap, found %d lines: %q", found, m.render())
	}
}

func TestAutoThemeUsesTerminalBackground(t *testing.T) {
	m := testModel()
	m.themeMode = themeAuto
	updated, _ := m.Update(tea.BackgroundColorMsg{Color: color.White})
	got := updated.(Model)
	if got.theme.IsDark {
		t.Fatal("white terminal should use light theme")
	}
	updated, _ = got.Update(tea.BackgroundColorMsg{Color: color.Black})
	got = updated.(Model)
	if !got.theme.IsDark {
		t.Fatal("black terminal should use dark theme")
	}
}

func TestSwitchToAutoKeepsCurrentThemeUntilTerminalAnswers(t *testing.T) {
	m := testModel()
	m.themeMode = themeLight
	m.theme = NewTheme(false)
	updated, _ := m.Update(press("t"))
	got := updated.(Model)
	if got.themeMode != themeAuto {
		t.Fatalf("mode = %q, want auto", got.themeMode)
	}
	if got.theme.IsDark {
		t.Fatal("switching to auto must not guess dark before terminal answers")
	}
	updated, _ = got.Update(tea.BackgroundColorMsg{Color: color.Black})
	got = updated.(Model)
	if !got.theme.IsDark {
		t.Fatal("auto should follow terminal background")
	}
}

func TestPartialSelectionKeepsOriginalAnsiStyle(t *testing.T) {
	line := "\x1b[31mred\x1b[0m plain"
	out := highlightCells(line, 0, 3, func(s string) string {
		return "\x1b[44m" + s + "\x1b[0m"
	})
	if !strings.Contains(out, "\x1b[31mred") {
		t.Fatalf("selected slice lost original red style: %q", out)
	}
	if !strings.Contains(out, "\x1b[44m") {
		t.Fatalf("selected slice lost selection background: %q", out)
	}
}
