package ui

import (
	"fmt"
	"image/color"
	"strings"
	"time"

	"charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mattn/go-runewidth"
)

const scopeWidth = 10

type navItem struct {
	label  string
	screen Screen
}

type navHit struct {
	start  int
	end    int
	screen Screen
}

func navItems() []navItem {
	ic := icons()
	return []navItem{
		{label: ic.Overview + " 1 总览", screen: ScreenOverview},
		{label: ic.Tasks + " 2 任务", screen: ScreenTasks},
		{label: ic.Config + " 3 配置", screen: ScreenConfig},
		{label: ic.Logs + " 4 日志", screen: ScreenLogs},
	}
}

func (m Model) View() tea.View {
	v := tea.NewView(m.render())
	v.AltScreen = true
	// 让终端默认背景也跟主题一致，这样 TUI 字符网格之外的窗口 padding 不会
	// 露出另一套底色。
	v.BackgroundColor = m.theme.Bg
	if m.copyMode {
		v.MouseMode = tea.MouseModeNone
	} else {
		v.MouseMode = tea.MouseModeAllMotion
	}
	return v
}

func (m Model) render() string {
	t := m.theme
	w, h := m.width, m.height
	if w <= 0 {
		w = 80
	}
	if h <= 0 {
		h = 24
	}
	if w < 60 || h < 16 {
		return m.renderTooSmall(w, h)
	}
	logo := m.logoLines(w)
	nav := m.renderNav(w)
	statusLines := m.renderStatusLines(w)
	// 标题区 3 行全部给 LogoBar（Surface）；导航区 3 行是
	// TabBar（Chrome）；内容区顶部再留 1 行（Bg）。
	bodyTop := len(logo) + 4
	bodyH := h - bodyTop - len(statusLines) - 1
	if bodyH < 1 {
		bodyH = 1
	}
	lines := make([]string, 0, h)
	lines = append(lines, logo...)
	lines = append(lines, "")
	lines = append(lines, nav)
	lines = append(lines, "")
	lines = append(lines, "")
	body := m.renderBody(w, bodyH)
	body = append(body, make([]string, max(0, bodyH-len(body)))...)
	if len(body) > bodyH {
		body = body[:bodyH]
	}
	lines = append(lines, body...)
	lines = append(lines, statusLines...)
	lines = append(lines, m.renderFooter(w))
	if len(lines) > h {
		lines = lines[:h]
	}
	for len(lines) < h {
		lines = append(lines, "")
	}
	for i, line := range lines {
		bg := t.Bg
		switch {
		case i < len(logo):
			bg = t.Surface
		case i < bodyTop-1:
			bg = t.Chrome
		case i >= h-2:
			bg = t.Chrome
		}
		lines[i] = fillLine(line, w, bg, t)
	}
	return strings.Join(lines, "\n")
}

func fillLine(s string, w int, bg color.Color, t Theme) string {
	if t.NoColor {
		return padRight(cut(s, w), w)
	}
	// Lip Gloss 的 Width 只补空格，遇到内容里的 ANSI reset 会把外层背景一起
	// 清掉，导致底色只包住文字。这里先把内容裁到 w，再在整行前后和每个
	// reset 后重新铺背景，终端里才是真正的一条整行底色。
	probe := t.plain().Background(bg).Render("X")
	prefix := ""
	if i := strings.Index(probe, "X"); i > 0 {
		prefix = probe[:i]
	}
	painted := prefix + padRight(cut(s, w), w)
	painted = strings.ReplaceAll(painted, "[0m", "[0m"+prefix)
	painted = strings.ReplaceAll(painted, "[m", "[m"+prefix)
	// Bubble Tea 的渲染器会裁掉行尾空格；用 EL 让终端按当前背景把本行剩余
	// 部分补齐，这样即使空格被裁，整行底色仍然铺满。
	return painted + "[K[0m"
}

func (m Model) renderTooSmall(w, h int) string {
	t := m.theme
	msg := fmt.Sprintf("终端太小：需要至少 80×24，当前 %d×%d", w, h)
	return strings.Join([]string{
		"",
		lipgloss.PlaceHorizontal(w, lipgloss.Center, t.bold(t.Warn).Render(msg)),
		"",
		lipgloss.PlaceHorizontal(w, lipgloss.Center, t.fg(t.Muted).Render("按 q 退出")),
	}, "\n")
}

// logoLines 固定占 3 行：品牌和标语都放中间行，上下留白。
// 之前用半块字符拼 3 行，窄终端/字体下会糊成色块，按约定回退到单行徽标。
func (m Model) logoLines(w int) []string {
	t := m.theme
	badge := t.bold(t.OnAccent).Background(t.Brand).Render(" WeMind ")
	tag := t.fg(t.Muted).Render("@wemind/cli 控制台 · v" + m.version)
	line := badge + "  " + tag
	return []string{"", lipgloss.PlaceHorizontal(w, lipgloss.Center, line), ""}
}

func (m Model) navRow() int {
	return len(m.logoLines(m.width)) + 1
}

func (m Model) bodyTop() int {
	return len(m.logoLines(m.width)) + 4
}

func (m Model) taskChipsRow() int {
	return m.bodyTop() + 2
}

func (m Model) logsChipsRow() int {
	return m.bodyTop() + 2
}

func (m Model) renderNav(w int) string {
	t := m.theme
	labels := make([]string, 0, len(navItems()))
	for _, it := range navItems() {
		label := "  " + it.label + "  "
		if it.screen == m.screen {
			labels = append(labels, t.bold(t.OnAccent).Background(t.Accent).Render(label))
		} else {
			labels = append(labels, t.fg(t.Muted).Render(label))
		}
	}
	nav := " " + strings.Join(labels, " ") + " "
	return padRight(cut(nav, w), w)
}

func navHits(w int) []navHit {
	items := navItems()
	total := 0
	for i, it := range items {
		total += runewidth.StringWidth("  " + it.label + "  ")
		if i < len(items)-1 {
			total++
		}
	}
	start := 1
	hits := make([]navHit, 0, len(items))
	x := start
	for i, it := range items {
		width := runewidth.StringWidth("  " + it.label + "  ")
		hits = append(hits, navHit{start: x, end: x + width, screen: it.screen})
		x += width
		if i < len(items)-1 {
			x++
		}
	}
	return hits
}

func (m Model) renderStatusLines(w int) []string {
	t := m.theme
	var msg string
	color := t.OK
	switch {
	case m.err != "":
		color = t.Error
		msg = "● 错误  " + m.err
	case m.status != "" && m.statusErr:
		color = t.Error
		msg = "● " + m.status
	case m.status != "":
		msg = "● " + m.status
	case m.loading && m.snap.FetchedAt.IsZero():
		color = t.Muted
		msg = "◌ 正在连接 daemon…"
	default:
		msg = "● 就绪"
		if !m.snap.FetchedAt.IsZero() {
			msg += "  最近刷新 " + m.snap.FetchedAt.Format("15:04:05")
		}
		msg += "  主题 " + t.modeLabel(m.themeMode)
	}
	if w < 1 {
		w = 1
	}
	lines := wrapText(msg, w)
	if len(lines) > 3 {
		lines = lines[:3]
		lines[2] = cut(lines[2], max(1, w-1)) + "…"
	}
	for i := range lines {
		lines[i] = t.fg(color).Render(lines[i])
	}
	return lines
}

func (m Model) renderFooter(w int) string {
	t := m.theme
	if m.paletteOpen {
		return t.fg(t.Muted).Render("输入筛选  ↑↓ 选择  enter 执行  esc 关闭")
	}
	if m.confirm != nil {
		verb := "停止"
		if m.confirm.Kind == "retry" {
			verb = "重试"
		}
		return t.fg(t.Warn).Render(fmt.Sprintf("确认%s #%d「%s」？  y 确认  n 取消", verb, m.confirm.ID, cut(m.confirm.Title, 30)))
	}
	if m.filterMode {
		return t.fg(t.Accent).Render("筛选: " + m.filter + "▏  enter 完成  esc 清除")
	}
	if m.configPicker {
		return t.fg(t.Muted).Render("↑↓ 选择  enter 确定  esc 取消")
	}
	keys := "↑↓ 移动  ←→/1-4 切换  enter 打开  / 文本筛选  f 状态筛选  t 主题  v 复制  ? 帮助  q 退出"
	if m.logsFilterMode {
		return t.fg(t.Accent).Render("日志过滤: " + m.logsQuery + "▏  enter 完成  esc 清除")
	}
	if m.screen == ScreenLogs {
		keys = "↑↓/PgUp/PgDn 滚动  l 级别  / 搜索  e 只看错误  p 暂停  f 刷新  t 主题  v 复制  q 退出"
	}
	if m.screen == ScreenConfig {
		keys = "↑↓ 选择  enter 编辑  r 刷新  [ ] 账号  t 主题  v 复制  q 退出"
		if m.configEdit {
			keys = "输入新值  enter 保存  esc 取消"
		}
	}
	if m.detail != nil {
		keys = "↑↓/PgUp/PgDn 滚动  s 停止  r 重试  esc 返回  t 主题  v 复制  q 退出"
	}
	return t.fg(t.Muted).Render(cut(keys, w))
}

func (m Model) renderBody(w, h int) []string {
	if m.paletteOpen {
		return m.renderPalette(w, h)
	}
	if m.configPicker {
		if m.screen == ScreenConfig {
			return m.renderConfigWithPicker(w, h)
		}
		return m.renderConfigPicker(w, h)
	}
	if m.helpOpen {
		return m.renderHelp(w, h)
	}
	if m.detail != nil {
		return m.renderDetail(w, h)
	}
	switch m.screen {
	case ScreenOverview:
		return m.renderOverview(w, h)
	case ScreenTasks:
		return m.renderTasks(w, h)
	case ScreenLogs:
		return m.renderLogs(w, h)
	case ScreenConfig:
		return m.renderConfig(w, h)
	}
	return nil
}

func (m Model) counts() (online, running, waiting, interrupted, onComputer, total int) {
	total = len(m.accounts)
	for _, a := range m.accounts {
		if a.HasRuntime {
			online++
		}
		if ov, ok := m.snap.Overviews[a.Key]; ok {
			running += ov.Tasks.Running
			waiting += ov.Tasks.Waiting
			interrupted += ov.Tasks.Interrupted
			onComputer += ov.Tasks.OnComputer
		}
	}
	return
}

func (m Model) renderOverview(w, h int) []string {
	online, running, waiting, interrupted, onComputer, total := m.counts()
	lines := make([]string, 0, h)
	if w >= 60 {
		cards := [][]string{
			m.kpiCard("账号", fmt.Sprintf("%d/%d", online, total), m.theme.OK, w),
			m.kpiCard("运行中", fmt.Sprint(running), m.theme.Accent, w),
			m.kpiCard("等你回复", fmt.Sprint(waiting), m.theme.Warn, w),
			m.kpiCard("待继续", fmt.Sprint(interrupted), m.theme.Muted, w),
		}
		lines = append(lines, joinCards(cards)...)
		if onComputer > 0 {
			lines = append(lines, m.theme.fg(m.theme.Muted).Render(fmt.Sprintf("待电脑继续 %d", onComputer)))
		}
		lines = append(lines, "", "")
	} else {
		lines = append(lines, m.theme.fg(m.theme.Muted).Render(
			fmt.Sprintf("账号 %d/%d  ·  运行 %d  ·  等你 %d  ·  待继续 %d  ·  待电脑 %d", online, total, running, waiting, interrupted, onComputer)))
	}
	headers := []string{"账号", "状态", "任务", "大脑", "运行"}
	widths := []int{14, 8, 8, max(10, w-52), 8}
	rows := make([][]string, 0, len(m.accounts))
	for _, acc := range m.accounts {
		status, tasks, brain, uptime := "■ 离线", "-", "-", "-"
		if ov, ok := m.snap.Overviews[acc.Key]; ok {
			status = "● 在线"
			tasks = fmt.Sprintf("%d/%d", ov.Tasks.Running, ov.Tasks.Total)
			brain = str(ov.Brain.Agent)
			if ov.Brain.Model != nil && *ov.Brain.Model != "" {
				brain += "/" + *ov.Brain.Model
			}
			uptime = shortDuration(time.Duration(ov.Daemon.UptimeMS) * time.Millisecond)
		}
		rows = append(rows, []string{acc.Label, status, tasks, brain, uptime})
	}
	if len(rows) == 0 {
		lines = append(lines, m.theme.fg(m.theme.Muted).Render("没有已登记账号。先在终端运行 wemind login。"))
		return lines
	}
	tableH := h - len(lines) - 1
	if tableH < 4 {
		tableH = 4
	}
	lines = append(lines, m.renderTable(headers, rows, widths, m.accountIx, w, tableH)...)
	if m.accountIx >= 0 && m.accountIx < len(m.accounts) && len(lines) < h {
		acc := m.accounts[m.accountIx]
		detail := fmt.Sprintf("选中 %s · %s", acc.Label, acc.Key)
		if acc.HasRuntime {
			detail += fmt.Sprintf(" · daemon %d · API %d", acc.Runtime.PID, acc.Runtime.Port)
		} else if acc.DiscoveryErr != "" {
			detail += " · " + acc.DiscoveryErr
		}
		lines = append(lines, m.theme.fg(m.theme.Muted).Render(cut(detail, w)))
	}
	return lines
}

func (m Model) kpiCard(label, value string, c color.Color, w int) []string {
	t := m.theme
	cardW := max(10, (w-3)/4)
	inner := cardW - 2
	border := t.borderStyle().Background(t.Bg)
	innerStyle := t.plain().Background(t.Bg)
	return []string{
		border.Render("╭" + strings.Repeat("─", inner) + "╮"),
		border.Render("│") + innerStyle.Render(t.fg(t.Muted).Render(padRight(" "+label, inner))) + border.Render("│"),
		border.Render("│") + innerStyle.Render(t.bold(c).Render(padRight(" "+value, inner))) + border.Render("│"),
		border.Render("╰" + strings.Repeat("─", inner) + "╯"),
	}
}

func joinCards(cards [][]string) []string {
	if len(cards) == 0 {
		return nil
	}
	out := make([]string, len(cards[0]))
	for i := range out {
		parts := make([]string, 0, len(cards))
		for _, c := range cards {
			if i < len(c) {
				parts = append(parts, c[i])
			}
		}
		out[i] = strings.Join(parts, " ")
	}
	return out
}

func (m Model) renderTasks(w, h int) []string {
	t := m.theme
	lines := []string{t.bold(t.Text).Render(fmt.Sprintf("%s 任务  ·  %d 条", icons().Tasks, len(m.tasks))), ""}
	chips := m.taskFilterOptions()
	parts := make([]string, 0, len(chips))
	for _, c := range chips {
		label := fmt.Sprintf(" %s %d ", c.Label, c.Count)
		if m.statusFilter == c.Key {
			parts = append(parts, t.bold(t.OnAccent).Background(t.Accent).Render(label))
		} else {
			parts = append(parts, t.fg(t.Muted).Render(label))
		}
	}
	lines = append(lines, strings.Join(parts, " "), "")
	if m.filter != "" {
		lines = append(lines, t.fg(t.Accent).Render("筛选: "+m.filter))
	}
	if len(m.tasks) == 0 {
		lines = append(lines, m.theme.fg(m.theme.Muted).Render("没有任务。"))
		return lines
	}
	headers := []string{"ID", "账号", "状态", "agent", "轮", "耗时", "摘要"}
	widths := []int{6, 12, 10, 8, 4, 8, max(8, w-58)}
	rows := make([][]string, 0, len(m.tasks))
	for _, t := range m.tasks {
		rows = append(rows, []string{
			fmt.Sprint(t.Task.ID),
			t.Account.Label,
			taskIcon(t.Task.Status) + " " + t.Task.StatusLabel,
			t.Task.Agent,
			fmt.Sprint(t.Task.Turns),
			shortDuration(time.Duration(t.Task.DurationMS) * time.Millisecond),
			t.Task.Summary,
		})
	}
	return append(lines, m.renderTable(headers, rows, widths, m.taskIx, w, h-len(lines))...)
}

func (m Model) renderTable(headers []string, rows [][]string, widths []int, selected int, w, h int) []string {
	t := m.theme
	if len(headers) == 0 {
		return nil
	}
	for len(widths) < len(headers) {
		widths = append(widths, 10)
	}
	// 总宽按终端宽度收缩最后一列，避免表格右侧被截断。
	used := len(headers) + 1
	for _, x := range widths {
		used += x + 2
	}
	if used > w {
		widths[len(widths)-1] -= used - w
		if widths[len(widths)-1] < 4 {
			widths[len(widths)-1] = 4
		}
	}
	seg := func(n int) string { return strings.Repeat("─", n+2) }
	var top, mid, bottom strings.Builder
	top.WriteString("╭")
	mid.WriteString("├")
	bottom.WriteString("╰")
	for i := range headers {
		if i > 0 {
			top.WriteString("┬")
			mid.WriteString("┼")
			bottom.WriteString("┴")
		}
		top.WriteString(seg(widths[i]))
		mid.WriteString(seg(widths[i]))
		bottom.WriteString(seg(widths[i]))
	}
	top.WriteString("╮")
	mid.WriteString("┤")
	bottom.WriteString("╯")
	cell := func(s string, width int, style lipgloss.Style) string {
		return style.Render(" " + padRight(cut(s, width), width) + " ")
	}
	sep := func(bg color.Color) string {
		return t.fg(t.Border).Background(bg).Render("│")
	}
	rowLine := func(cells []string, cellStyle lipgloss.Style, bg color.Color, left string) string {
		var b strings.Builder
		b.WriteString(left)
		for i, c := range cells {
			if i > 0 {
				b.WriteString(sep(bg))
			}
			b.WriteString(cell(c, widths[i], cellStyle))
		}
		b.WriteString(sep(bg))
		return cut(b.String(), w)
	}
	tableBorder := t.borderStyle().Background(t.Bg)
	out := []string{tableBorder.Render(cut(top.String(), w))}
	out = append(out, rowLine(headers, t.bold(t.Muted).Background(t.Bg), t.Bg, sep(t.Bg)))
	out = append(out, tableBorder.Render(cut(mid.String(), w)))
	maxRows := h - 4
	if maxRows < 1 {
		maxRows = 1
	}
	start := 0
	if selected >= maxRows {
		start = selected - maxRows + 1
	}
	for i := start; i < len(rows) && i < start+maxRows; i++ {
		cellStyle := t.fg(t.Text).Background(t.Bg)
		bg := t.Bg
		left := sep(bg)
		if i == selected {
			cellStyle = t.selectedStyle()
			bg = t.Selected
			left = t.fg(t.Accent).Background(t.Selected).Render("▌")
		}
		out = append(out, rowLine(rows[i], cellStyle, bg, left))
	}
	out = append(out, tableBorder.Render(cut(bottom.String(), w)))
	return out
}

func (m Model) renderDetail(w, h int) []string {
	t := m.theme
	d := m.detail
	if d == nil {
		return []string{t.fg(t.Muted).Render("任务详情加载中…")}
	}
	lines := []string{
		t.bold(t.Text).Render(fmt.Sprintf("%s  #%d  %s", taskIcon(d.Status), d.ID, d.StatusLabel)),
		"",
		fmt.Sprintf("%s  %s", t.fg(t.Muted).Render("账号:"), m.detailAccount.Label),
		fmt.Sprintf("%s  %s", t.fg(t.Muted).Render("agent:"), d.Agent),
		fmt.Sprintf("%s  %d", t.fg(t.Muted).Render("轮次:"), d.Turns),
		fmt.Sprintf("%s  %s", t.fg(t.Muted).Render("开始:"), formatStartedAt(d.StartedAt)),
		fmt.Sprintf("%s  %s", t.fg(t.Muted).Render("耗时:"), formatDuration(d.StartedAt, d.DurationMS)),
	}
	if d.Cwd != nil && *d.Cwd != "" {
		lines = append(lines, "目录: "+*d.Cwd)
	}
	if d.Summary != "" {
		lines = append(lines, "摘要: "+d.Summary)
	}
	lines = append(lines, "", t.fg(t.Muted).Render("最近输出:"))
	out := ""
	if d.LastOutput != nil {
		out = *d.LastOutput
	}
	if strings.TrimSpace(out) == "" {
		out = "（没有输出）"
	}
	outLines := wrapText(out, max(10, w-2))
	maxLines := h - len(lines)
	if maxLines < 3 {
		maxLines = 3
	}
	m.detailIx = clamp(m.detailIx, 0, max(0, len(outLines)-1))
	end := min(len(outLines), m.detailIx+maxLines)
	for _, line := range outLines[m.detailIx:end] {
		lines = append(lines, line)
	}
	return lines
}

func (m Model) renderLogs(w, h int) []string {
	t := m.theme
	acc := m.currentAccount()
	logs := m.filteredLogs()
	total := 0
	if m.logs != nil {
		total = m.logs.Total
	}
	page := 1
	pages := 1
	visible := m.logsPageSize()
	if len(logs) > 0 {
		page = m.logsIx/visible + 1
		pages = (len(logs) + visible - 1) / visible
	}
	head := fmt.Sprintf("%s 日志  ·  %s  ·  %d/%d 行  ·  第 %d/%d 页", icons().Logs, acc.Label, len(logs), total, page, pages)
	if m.logsPaused {
		head += "  [已暂停]"
	}
	if m.logsErrors {
		head += "  [只看错误]"
	}
	lines := []string{t.bold(t.Text).Render(head), ""}
	chips := []struct {
		key, label string
	}{
		{"", "全部"}, {"ERROR", "ERROR"}, {"WARN", "WARN"}, {"INFO", "INFO"}, {"DEBUG", "DEBUG"},
	}
	parts := make([]string, 0, len(chips))
	for _, c := range chips {
		label := " " + c.label + " "
		if strings.EqualFold(m.logsLevel, c.key) {
			parts = append(parts, t.bold(t.OnAccent).Background(t.Accent).Render(label))
		} else {
			parts = append(parts, t.fg(t.Muted).Render(label))
		}
	}
	if m.logsQuery != "" {
		parts = append(parts, t.fg(t.Accent).Render("筛选: "+m.logsQuery))
	}
	lines = append(lines, strings.Join(parts, " "), "")
	if len(logs) == 0 {
		return append(lines, t.fg(t.Muted).Render("没有匹配日志。"))
	}
	m.logsIx = clamp(m.logsIx, 0, max(0, len(logs)-1))
	maxLines := h - len(lines)
	if maxLines < 3 {
		maxLines = 3
	}
	body := make([]string, 0, maxLines)
	for idx := m.logsIx; idx < len(logs); idx++ {
		if len(body) >= maxLines {
			break
		}
		raw := logs[idx]
		p := parseLogLine(raw)
		prefix := t.fg(t.Muted).Render(p.time) + " " + m.scopeStyle(p.scope).Render(padRight(p.scope, scopeWidth)) + " " + m.levelStyle(p.level).Render(p.level) + " "
		prefixWidth := lipgloss.Width(prefix)
		msgWidth := max(4, w-prefixWidth-2)
		for i, part := range wrapText(p.msg, msgWidth) {
			if len(body) >= maxLines {
				break
			}
			line := prefix + part
			if i > 0 {
				line = strings.Repeat(" ", prefixWidth) + part
			}
			line = padRight(line, w-2)
			if from, to, ok := m.selectionRange(idx, i, w-2); ok {
				if from == 0 && to == w-2 {
					// 整行选中必须用 fillLine：highlightCells 只包住文字，
					// 文本里的 ANSI reset 会把后面的空格背景清掉。
					line = fillLine(line, w-2, t.Selected, t)
				} else {
					line = highlightCells(line, from, to, t.paintSelected)
				}
			}
			body = append(body, line)
		}
	}
	body = m.addScrollbar(body, w, m.logsIx, len(logs), len(body), true)
	return append(lines, body...)
}

func (m Model) scopeStyle(scope string) lipgloss.Style {
	h := 0
	for _, r := range scope {
		h = (h*31 + int(r)) % 6
	}
	t := m.theme
	styles := []lipgloss.Style{
		t.fg(t.Info), t.fg(t.Brand), t.fg(t.Accent),
		t.fg(t.Warn), t.fg(t.OK), t.fg(t.Error),
	}
	return styles[h]
}

func (m Model) levelStyle(level string) lipgloss.Style {
	t := m.theme
	switch level {
	case "ERROR":
		return t.bold(t.Error)
	case "WARN":
		return t.fg(t.Warn)
	case "DEBUG":
		return t.fg(t.Muted)
	default:
		return t.fg(t.Info)
	}
}

func (m Model) addScrollbar(lines []string, w, offset, total, visible int, always bool) []string {
	if w < 4 || len(lines) == 0 {
		return lines
	}
	t := m.theme
	thumb := 0
	if total > visible && visible > 0 {
		thumb = max(1, visible*visible/total)
	}
	pos := 0
	if total > visible && visible > thumb {
		pos = offset * (visible - thumb) / (total - visible)
	}
	out := make([]string, len(lines))
	for i, line := range lines {
		line = cut(line, w-2)
		line = padRight(line, w-2)
		bar := " "
		if always {
			bar = t.fg(t.Border).Render("│")
		}
		if total > visible {
			if i >= pos && i < pos+thumb {
				bar = t.fg(t.Accent).Render("█")
			}
		}
		out[i] = line + " " + bar
	}
	return out
}

func (m Model) renderConfig(w, h int) []string {
	t := m.theme
	if m.config == nil {
		return []string{t.fg(t.Muted).Render("配置加载中…")}
	}
	entries := m.configEntries()
	if len(entries) == 0 {
		return []string{t.fg(t.Muted).Render("没有可显示的配置。")}
	}
	m.configIx = clamp(m.configIx, 0, len(entries)-1)
	lines := []string{
		t.bold(t.Text).Render(icons().Config + " 配置  ·  " + m.configAccount.Label),
		"",
		t.fg(t.Muted).Render("↑↓ 选择  enter 编辑/选择  r 刷新  [ ] 切账号  t 主题"),
		"",
	}
	headers := []string{"组", "字段", "值", "状态"}
	widths := []int{6, 12, max(10, w-44), 10}
	rows := make([][]string, 0, len(entries))
	for i, e := range entries {
		value := e.Value
		if m.configEdit && i == m.configIx {
			value = m.configDraft
		}
		if value == "" {
			value = "—"
		}
		status := "只读"
		valueText := t.fg(t.Muted).Render(value)
		statusText := t.fg(t.Muted).Render(status)
		if e.Editable {
			status = "可编辑"
			valueText = t.fg(t.Accent).Render(value)
			statusText = t.fg(t.Accent).Render(status)
		}
		if m.configEdit && i == m.configIx {
			status = "编辑中"
			valueText = t.fg(t.Warn).Render(value + "▏")
			statusText = t.bold(t.Warn).Render(status)
		}
		rows = append(rows, []string{e.Group, e.Label, valueText, statusText})
	}
	lines = append(lines, m.renderTable(headers, rows, widths, m.configIx, w, h-4)...)
	if m.configEdit && len(lines) < h {
		lines = append(lines, t.fg(t.Warn).Render(cut("编辑中：enter 保存，esc 取消；agent/worker 会弹出可选列表", w)))
	}
	return lines
}

func (m Model) pickerBox(w int) []string {
	t := m.theme
	title := "选择 " + m.configPickerTitle
	if m.configPickerTitle == "worker" {
		title = "选择 worker agent"
	}
	if len(m.configPickerValues) == 0 {
		return []string{t.fg(t.Muted).Render("没有可选的 agent。")}
	}
	boxW := min(48, max(26, w-6))
	inner := boxW - 2
	ix := clamp(m.configPickerIx, 0, len(m.configPickerValues)-1)
	visible := min(len(m.configPickerValues), 8)
	start := 0
	if ix >= visible {
		start = ix - visible + 1
	}
	lines := []string{
		t.fg(t.Brand).Render("╭" + strings.Repeat("─", inner) + "╮"),
		t.fg(t.Brand).Render("│") + t.bold(t.Brand).Render(padRight(" "+title, inner)) + t.fg(t.Brand).Render("│"),
		t.fg(t.Brand).Render("├" + strings.Repeat("─", inner) + "┤"),
	}
	for i := start; i < len(m.configPickerValues) && i < start+visible; i++ {
		value := m.configPickerValues[i]
		line := " " + value
		if i == ix {
			lines = append(lines, t.fg(t.Brand).Render("│")+t.selectedStyle().Render(padRight(line, inner))+t.fg(t.Brand).Render("│"))
		} else {
			lines = append(lines, t.fg(t.Brand).Render("│")+padRight(line, inner)+t.fg(t.Brand).Render("│"))
		}
	}
	lines = append(lines,
		t.fg(t.Brand).Render("╰"+strings.Repeat("─", inner)+"╯"),
		t.fg(t.Muted).Render("↑↓ 选择  enter 确定  esc 取消"),
	)
	return lines
}

func (m Model) renderConfigPicker(w, h int) []string {
	return m.pickerBox(w)
}

func (m Model) renderConfigWithPicker(w, h int) []string {
	base := m.renderConfig(w, h)
	box := m.pickerBox(w)
	return overlayLines(base, box, w, max(0, (h-len(box))/2))
}

// overlayLines 把 box 居中盖在 base 上；只替换 box 覆盖的列，两侧保留
// 配置页的真实内容，这样弹窗不会把整页顶掉。
func overlayLines(base, box []string, w, y int) []string {
	if len(box) == 0 {
		return base
	}
	for len(base) < y+len(box) {
		base = append(base, "")
	}
	boxW := 0
	for _, line := range box {
		boxW = max(boxW, lipgloss.Width(line))
	}
	x := max(0, (w-boxW)/2)
	out := make([]string, len(base))
	copy(out, base)
	for i, line := range box {
		row := y + i
		if row < 0 || row >= len(out) {
			continue
		}
		baseLine := padRight(out[row], w)
		left := ansi.Truncate(baseLine, x, "")
		right := ansi.TruncateLeft(baseLine, x+boxW, "")
		out[row] = left + padRight(line, boxW) + right
	}
	return out
}

func valueOr(v string) string {
	if v == "" {
		return "—"
	}
	return v
}

func (m Model) renderPalette(w, h int) []string {
	t := m.theme
	items := m.filteredPalette()
	ic := icons()
	lines := []string{
		t.bold(t.Text).Render(ic.Search + " 命令面板"),
		t.fg(t.Muted).Render("输入筛选  ↑↓ 选择  enter 执行  esc 关闭"),
		"",
		t.fg(t.Warn).Render("> " + m.paletteQuery + "▏"),
		"",
	}
	if len(items) == 0 {
		return append(lines, t.fg(t.Muted).Render("（没有匹配的命令）"))
	}
	ix := min(m.paletteIx, len(items)-1)
	visible := h - len(lines)
	if visible < 3 {
		visible = 3
	}
	start := 0
	if ix >= visible {
		start = ix - visible + 1
	}
	for i := start; i < len(items) && i < start+visible; i++ {
		item := items[i]
		line := fmt.Sprintf("%-20s %s", item.label, t.fg(t.Muted).Render(item.hint))
		if i == ix {
			lines = append(lines, t.selectedStyle().Render(cut("▸ "+line, w)))
		} else {
			lines = append(lines, "  "+cut(line, w-2))
		}
	}
	return lines
}

func (m Model) renderHelp(w, h int) []string {
	t := m.theme
	lines := []string{
		t.bold(t.Text).Render("快捷键"),
		"",
		"↑ / ↓            上下移动或滚动",
		"← / →            切换页面",
		"1 / 2 / 3 / 4    总览 / 任务 / 配置 / 日志（也可点击）",
		"ctrl+p / :       打开命令面板",
		"enter            打开任务详情",
		"/                筛选任务（任务页）",
		"[ / ]            切换账号",
		"s                停止任务（详情页，需确认）",
		"r                重试中断任务（详情页，需确认）",
		"e / p / f        日志只看错误 / 暂停 / 立即刷新",
		"l / /            日志级别过滤 / 搜索；PgUp/PgDn 翻页，g/G 顶部/底部",
		"f                任务页循环状态筛选（全部/运行/等你/待继续）",
		"配置页 ↑↓ 选择，enter/e 编辑，枚举值直接 enter 切换",
		"t                切换主题：自动（跟随终端背景）/ 深色 / 浅色（会保存）",
		"鼠标拖动日志      按字符选择；拖到顶部/底部自动滚动，松开复制",
		"y / Y            复制选中日志 / 可见日志 / 全部筛选日志",
		"v                原生复制模式：释放鼠标捕获，拖选复制；多数终端也可 Shift+拖动",
		"esc              清除日志选区 / 返回上一页",
		"?                打开或关闭帮助",
		"q                退出",
		"",
		t.fg(t.Muted).Render("TUI 只本机使用；所有请求都走 daemon 的 /api/v1。"),
	}
	if m.statusDetail != "" {
		lines = append(lines, "", t.bold(t.Error).Render("最近错误"))
		for _, line := range wrapText(m.statusDetail, max(20, w-2)) {
			lines = append(lines, t.fg(t.Muted).Render(line))
		}
	}
	if len(lines) > h {
		lines = lines[:h]
	}
	return lines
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
	case "on_computer":
		return "🖥"
	default:
		return "·"
	}
}

func formatStartedAt(ms int64) string {
	if ms <= 0 {
		return "未开始"
	}
	return time.UnixMilli(ms).Format("2006-01-02 15:04:05")
}

func formatDuration(startedAt, durationMs int64) string {
	if startedAt <= 0 {
		return "—"
	}
	return shortDuration(time.Duration(durationMs) * time.Millisecond)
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
	if ansi.StringWidth(s) <= w {
		return s
	}
	return ansi.Truncate(s, w, "…")
}

func padRight(s string, w int) string {
	pad := w - ansi.StringWidth(s)
	if pad <= 0 {
		return s
	}
	return s + strings.Repeat(" ", pad)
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
