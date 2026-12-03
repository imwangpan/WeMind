package ui

import (
	"fmt"
	"strings"
	"time"

	"charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mattn/go-runewidth"
)

var (
	titleStyle  = lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("12"))
	mutedStyle  = lipgloss.NewStyle().Foreground(lipgloss.Color("8"))
	errorStyle  = lipgloss.NewStyle().Foreground(lipgloss.Color("9"))
	okStyle     = lipgloss.NewStyle().Foreground(lipgloss.Color("10"))
	warnStyle   = lipgloss.NewStyle().Foreground(lipgloss.Color("11"))
	tabActive   = lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("0")).Background(lipgloss.Color("12"))
	rowSelected = lipgloss.NewStyle().Foreground(lipgloss.Color("0")).Background(lipgloss.Color("12"))
	borderStyle = lipgloss.NewStyle().Foreground(lipgloss.Color("8"))
	detailKey   = lipgloss.NewStyle().Foreground(lipgloss.Color("8"))
	detailValue = lipgloss.NewStyle()
)

func (m Model) View() tea.View {
	content := m.render()
	v := tea.NewView(content)
	v.AltScreen = true
	return v
}

func (m Model) render() string {
	w := m.width
	if w < 40 {
		w = 40
	}
	lines := make([]string, 0, m.height)
	lines = append(lines, m.renderHeader(w))
	lines = append(lines, m.renderTabs())
	lines = append(lines, m.renderStatusBar(w))
	lines = append(lines, "")

	body := m.renderBody(w)
	lines = append(lines, body...)

	for len(lines) < m.height-2 {
		lines = append(lines, "")
	}
	lines = append(lines, borderStyle.Render(strings.Repeat("─", w)))
	lines = append(lines, m.renderFooter(w))
	if len(lines) > m.height {
		lines = lines[:m.height]
	}
	return strings.Join(lines, "\n")
}

func (m Model) renderHeader(w int) string {
	left := titleStyle.Render("WeMind TUI") + " " + mutedStyle.Render(m.version)
	right := ""
	if len(m.accounts) > 0 {
		acc := m.currentAccount()
		right = fmt.Sprintf("账号 %d/%d  %s", m.accountIx+1, len(m.accounts), acc.Label)
	} else {
		right = "无账号"
	}
	gap := w - runewidth.StringWidth("WeMind TUI "+m.version) - runewidth.StringWidth(right)
	if gap < 1 {
		gap = 1
	}
	return left + strings.Repeat(" ", gap) + mutedStyle.Render(right)
}

func (m Model) renderTabs() string {
	names := []string{"总览", "任务", "日志", "配置"}
	parts := make([]string, 0, len(names))
	for i, name := range names {
		label := fmt.Sprintf("%d %s", i+1, name)
		if Screen(i) == m.screen {
			parts = append(parts, tabActive.Render(" "+label+" "))
		} else {
			parts = append(parts, mutedStyle.Render(" "+label+" "))
		}
	}
	return strings.Join(parts, " ")
}

func (m Model) renderStatusBar(w int) string {
	msg := ""
	switch {
	case m.err != "":
		msg = errorStyle.Render("错误: " + cut(m.err, w-8))
	case m.status != "":
		msg = okStyle.Render(m.status)
	case m.loading:
		msg = mutedStyle.Render("刷新中…")
	default:
		msg = mutedStyle.Render("就绪")
	}
	if m.snap.FetchedAt.IsZero() == false {
		msg += mutedStyle.Render("  " + m.snap.FetchedAt.Format("15:04:05"))
	}
	return msg
}

func (m Model) renderFooter(w int) string {
	if m.confirm != nil {
		verb := "停止"
		if m.confirm.Kind == "retry" {
			verb = "重试"
		}
		return warnStyle.Render(fmt.Sprintf("确认%s #%d「%s」？  y 确认  n 取消", verb, m.confirm.ID, cut(m.confirm.Title, 30)))
	}
	if m.filterMode {
		return "筛选: " + m.filter + "▏  enter 完成  esc 清除"
	}
	keys := "1-4 切换  j/k 移动  enter 详情  r 刷新  [ ] 切账号  ? 帮助  q 退出"
	if m.screen == ScreenLogs {
		keys = "j/k 滚动  e 只看错误  p 暂停  f 立即刷新  [ ] 切账号  esc 返回  q 退出"
	}
	if m.screen == ScreenConfig {
		keys = "r 刷新  [ ] 切账号  esc 返回  q 退出"
	}
	if m.detail != nil {
		keys = "j/k 滚动  s 停止  r 重试  esc 返回  q 退出"
	}
	return mutedStyle.Render(cut(keys, w))
}

func (m Model) renderBody(w int) []string {
	if m.helpOpen {
		return m.renderHelp()
	}
	if m.detail != nil {
		return m.renderDetail(w)
	}
	switch m.screen {
	case ScreenOverview:
		return m.renderOverview(w)
	case ScreenTasks:
		return m.renderTasks(w)
	case ScreenLogs:
		return m.renderLogs(w)
	case ScreenConfig:
		return m.renderConfig(w)
	}
	return nil
}

func (m Model) renderOverview(w int) []string {
	lines := []string{mutedStyle.Render("账号总览（j/k 选择，enter 看任务）"), ""}
	if len(m.accounts) == 0 {
		return append(lines, "（没有已登记账号；先在终端运行 `wemind login`。）")
	}
	for i, acc := range m.accounts {
		selected := i == m.accountIx
		line := ""
		if errText, bad := m.snap.Errors[acc.Key]; bad {
			line = fmt.Sprintf("%-14s 离线  %s", acc.Label, cut(errText, max(10, w-30)))
		} else if ov, ok := m.snap.Overviews[acc.Key]; ok {
			brain := "-"
			if ov.Brain.Agent != nil {
				brain = *ov.Brain.Agent
				if ov.Brain.Model != nil && *ov.Brain.Model != "" {
					brain += "/" + *ov.Brain.Model
				}
			}
			line = fmt.Sprintf(
				"%-14s daemon %-6d 运行 %-8s brain %-18s 任务 %d  运行 %d  等待 %d",
				acc.Label, ov.Daemon.PID, shortDuration(time.Duration(ov.Daemon.UptimeMS)*time.Millisecond),
				brain, ov.Tasks.Total, ov.Tasks.Running, ov.Tasks.Waiting,
			)
		} else {
			line = fmt.Sprintf("%-14s 等待刷新…", acc.Label)
		}
		if selected {
			line = "> " + line
			lines = append(lines, rowSelected.Render(cut(line, w)))
		} else {
			lines = append(lines, "  "+cut(line, w-2))
		}
	}
	return lines
}

func (m Model) renderTasks(w int) []string {
	lines := make([]string, 0)
	head := fmt.Sprintf("%-5s %-12s %-10s %-7s %-6s %-9s %s", "ID", "账号", "状态", "agent", "轮", "耗时", "摘要")
	lines = append(lines, mutedStyle.Render(cut(head, w)))
	if m.filter != "" {
		lines = append(lines, mutedStyle.Render("筛选: "+cut(m.filter, w-6)))
	}
	if len(m.tasks) == 0 {
		lines = append(lines, "", "（没有任务。）")
		return lines
	}
	visible := m.bodyHeight() - len(lines)
	if visible < 3 {
		visible = 3
	}
	start := 0
	if m.taskIx >= visible {
		start = m.taskIx - visible + 1
	}
	for i := start; i < len(m.tasks) && i < start+visible; i++ {
		t := m.tasks[i]
		status := taskIcon(t.Task.Status) + " " + t.Task.StatusLabel
		row := fmt.Sprintf("%-5d %-12s %-10s %-7s %-6d %-9s %s",
			t.Task.ID, cut(t.Account.Label, 12), cut(status, 10), cut(t.Task.Agent, 7),
			t.Task.Turns, shortDuration(time.Duration(t.Task.DurationMS)*time.Millisecond),
			cut(t.Task.Summary, max(10, w-62)))
		if i == m.taskIx {
			lines = append(lines, rowSelected.Render(cut("> "+row, w)))
		} else {
			lines = append(lines, "  "+cut(row, w-2))
		}
	}
	return lines
}

func (m Model) renderDetail(w int) []string {
	d := m.detail
	if d == nil {
		return []string{"任务详情加载中…"}
	}
	lines := []string{
		fmt.Sprintf("%s  #%d  %s", taskIcon(d.Status), d.ID, d.StatusLabel),
		fmt.Sprintf("%s  %s", detailKey.Render("账号:"), m.detailAccount.Label),
		fmt.Sprintf("%s  %s", detailKey.Render("agent:"), d.Agent),
		fmt.Sprintf("%s  %d", detailKey.Render("轮次:"), d.Turns),
		fmt.Sprintf("%s  %s", detailKey.Render("开始:"), time.UnixMilli(d.StartedAt).Format("2006-01-02 15:04:05")),
		fmt.Sprintf("%s  %s", detailKey.Render("耗时:"), shortDuration(time.Duration(d.DurationMS)*time.Millisecond)),
	}
	if d.Cwd != nil && *d.Cwd != "" {
		lines = append(lines, detailValue.Render("目录: "+*d.Cwd))
	}
	if d.Summary != "" {
		lines = append(lines, detailValue.Render("摘要: "+cut(d.Summary, w-8)))
	}
	lines = append(lines, "", mutedStyle.Render("最近输出:"))
	out := ""
	if d.LastOutput != nil {
		out = *d.LastOutput
	}
	outLines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if out == "" {
		outLines = []string{"（没有输出）"}
	}
	maxLines := m.bodyHeight() - len(lines)
	if maxLines < 3 {
		maxLines = 3
	}
	if m.detailIx > len(outLines)-1 {
		m.detailIx = max(0, len(outLines)-1)
	}
	end := min(len(outLines), m.detailIx+maxLines)
	for _, line := range outLines[m.detailIx:end] {
		lines = append(lines, cut(line, w))
	}
	return lines
}

func (m Model) renderLogs(w int) []string {
	acc := m.currentAccount()
	head := fmt.Sprintf("日志  %s", acc.Label)
	if m.logs != nil {
		head += fmt.Sprintf("  %s  %d/%d 行", m.logs.Path, len(m.logs.Shown), m.logs.Total)
	}
	if m.logsPaused {
		head += "  [已暂停]"
	}
	if m.logsErrors {
		head += "  [只看错误]"
	}
	lines := []string{mutedStyle.Render(cut(head, w)), ""}
	if m.logs == nil {
		return append(lines, "日志加载中…")
	}
	if len(m.logs.Shown) == 0 {
		return append(lines, "（没有匹配日志。）")
	}
	maxLines := m.bodyHeight() - len(lines)
	if maxLines < 3 {
		maxLines = 3
	}
	end := min(len(m.logs.Shown), m.logsIx+maxLines)
	for _, line := range m.logs.Shown[m.logsIx:end] {
		lines = append(lines, cut(line, w))
	}
	return lines
}

func (m Model) renderConfig(w int) []string {
	if m.config == nil {
		return []string{"配置加载中…"}
	}
	c := m.config
	lines := []string{
		fmt.Sprintf("%s  %s", detailKey.Render("账号:"), m.configAccount.Label),
		fmt.Sprintf("%s  %s", detailKey.Render("数据目录:"), c.DataDir),
		fmt.Sprintf("%s  %s", detailKey.Render("homeMode:"), c.HomeMode),
		fmt.Sprintf("%s  agent=%s model=%s worker=%s", detailKey.Render("大脑:"), str(c.Brain.Agent), str(c.Brain.Model), str(c.Brain.WorkerAgent)),
		fmt.Sprintf("%s  replyStyle=%s delegation=%s", detailKey.Render("微信:"), str(c.WeChat.ReplyStyle), c.WeChat.Delegation),
		fmt.Sprintf("%s  running=%v port=%s", detailKey.Render("控制 MCP:"), c.ControlMCP.Running, port(c.ControlMCP.Port)),
		"",
		fmt.Sprintf("%s  %s", detailKey.Render("brain.json:"), c.Files.Brain),
		fmt.Sprintf("%s  %s", detailKey.Render("微信设置:"), c.Files.WeChat),
		fmt.Sprintf("%s  %s", detailKey.Render("homeMode 文件:"), c.Files.HomeMode),
		"",
		mutedStyle.Render("只读；token 和进程参数不会显示。"),
	}
	return lines
}

func (m Model) renderHelp() []string {
	return []string{
		titleStyle.Render("快捷键"),
		"",
		"1 / 2 / 3 / 4    总览 / 任务 / 日志 / 配置",
		"j / k            上下移动或滚动",
		"enter            打开任务详情",
		"/                筛选任务（任务页）",
		"[ / ]            切换账号（日志/配置/总览）",
		"s                停止任务（详情页，需确认）",
		"r                重试中断任务（详情页，需确认）",
		"e / p / f        日志只看错误 / 暂停 / 立即刷新",
		"esc              返回上一页",
		"?                打开或关闭帮助",
		"q                退出",
		"",
		mutedStyle.Render("TUI 只本机使用；所有请求都走 daemon 的 /api/v1。"),
	}
}

func taskIcon(status string) string {
	switch status {
	case "running":
		return "●"
	case "pending":
		return "○"
	case "waiting":
		return "…"
	case "interrupted":
		return "‖"
	default:
		return "·"
	}
}

func shortDuration(d time.Duration) string {
	if d <= 0 {
		return "-"
	}
	if d < time.Minute {
		return fmt.Sprintf("%ds", int(d.Seconds()))
	}
	if d < time.Hour {
		return fmt.Sprintf("%dm%02ds", int(d.Minutes()), int(d.Seconds())%60)
	}
	return fmt.Sprintf("%dh%02dm", int(d.Hours()), int(d.Minutes())%60)
}

func cut(s string, w int) string {
	if w <= 0 {
		return ""
	}
	if runewidth.StringWidth(s) <= w {
		return s
	}
	return runewidth.Truncate(s, w, "…")
}

func str(s *string) string {
	if s == nil || *s == "" {
		return "-"
	}
	return *s
}

func port(p *int) string {
	if p == nil || *p == 0 {
		return "-"
	}
	return fmt.Sprint(*p)
}
