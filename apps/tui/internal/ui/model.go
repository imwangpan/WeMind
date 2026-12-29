package ui

import (
	"context"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mattn/go-runewidth"

	"github.com/imwangpan/WeMind/apps/tui/internal/api"
)

type Screen int

const (
	ScreenOverview Screen = iota
	ScreenTasks
	ScreenLogs
	ScreenConfig
	ScreenHelp
)

type snapshot struct {
	Overviews map[string]api.Overview
	Tasks     map[string][]api.Task
	Errors    map[string]string
	FetchedAt time.Time
}

type taskItem struct {
	Account api.Account
	Task    api.Task
}

type confirmState struct {
	Kind    string // stop / retry
	Account api.Account
	ID      int
	Title   string
}

type Model struct {
	version string
	width   int
	height  int

	accounts []api.Account
	snap     snapshot
	tasks    []taskItem

	screen    Screen
	accountIx int
	taskIx    int
	detailIx  int
	logsIx    int

	scrollDragging  bool
	scrollStartY    int
	scrollStartIx   int
	scrollTarget    int
	scrollAnimating bool

	selActive   bool
	selStart    int
	selEnd      int
	selStartRow int
	selEndRow   int
	selStartCol int
	selEndCol   int
	selLastCol  int
	selPending  bool
	selDragging bool
	selMoved    bool
	selAutoDir  int
	selAutoOn   bool

	detail             *api.TaskDetail
	detailAccount      api.Account
	logs               *api.Logs
	logsAccount        api.Account
	config             *api.Config
	configAccount      api.Account
	configIx           int
	configEdit         bool
	configDraft        string
	configPicker       bool
	configPickerIx     int
	configPickerValues []string
	configPickerTitle  string

	confirm        *confirmState
	paletteOpen    bool
	paletteIx      int
	paletteQuery   string
	filter         string
	filterMode     bool
	statusFilter   string
	logsErrors     bool
	logsPaused     bool
	logsLevel      string
	logsQuery      string
	logsFilterMode bool
	copyMode       bool
	helpOpen       bool

	loading      bool
	status       string
	statusErr    bool
	statusDetail string
	err          string

	theme     Theme
	themeMode string
}

type refreshMsg struct {
	snap snapshot
}
type discoverMsg struct {
	accounts []api.Account
	err      error
}
type tickMsg time.Time
type detailMsg struct {
	account api.Account
	detail  *api.TaskDetail
	err     error
}
type logsMsg struct {
	account api.Account
	logs    api.Logs
	err     error
}
type configMsg struct {
	account api.Account
	config  *api.Config
	err     error
}
type configUpdateMsg struct {
	account api.Account
	update  api.ConfigUpdate
	err     error
}
type actionMsg struct {
	kind    string
	account api.Account
	id      int
	message string
	err     error
}

func New(accounts []api.Account, version string) Model {
	m := Model{
		version:  version,
		accounts: accounts,
		width:    100,
		height:   30,
		tasks:    []taskItem{},
		snap: snapshot{
			Overviews: map[string]api.Overview{},
			Tasks:     map[string][]api.Task{},
			Errors:    map[string]string{},
		},
		loading: true,
	}
	// daemon 是主题的持久化来源；TUI 可能运行在沙箱里，写不了自己的目录。
	mode := ""
	modeCh := make(chan string, len(accounts))
	var wg sync.WaitGroup
	for _, account := range accounts {
		if !account.HasRuntime {
			continue
		}
		wg.Add(1)
		go func(account api.Account) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
			defer cancel()
			if got, err := account.Client().Theme(ctx); err == nil {
				modeCh <- got.Theme
			}
		}(account)
	}
	wg.Wait()
	close(modeCh)
	for got := range modeCh {
		if got != "" {
			mode = got
			break
		}
	}
	if mode == "" {
		mode, _ = loadThemeMode()
	}
	m.themeMode = mode
	m.theme = NewTheme(mode != themeLight)
	return m
}

type themeSavedMsg struct {
	mode string
	err  error
}

// saveThemeCmd 首选 daemon；daemon 不可用时才退回本地文件。
func saveThemeCmd(mode string, client *api.Client) tea.Cmd {
	return func() tea.Msg {
		// 首选 daemon：它是设备级主题的唯一持久化来源，也能避开沙箱写权限。
		var apiErr error
		if client != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			apiErr = func() error {
				defer cancel()
				_, err := client.UpdateTheme(ctx, mode)
				return err
			}()
			if apiErr == nil {
				return themeSavedMsg{mode: mode}
			}
		}
		err := saveThemeMode(mode)
		if err == nil {
			return themeSavedMsg{mode: mode}
		}
		if apiErr != nil {
			err = fmt.Errorf("daemon 保存失败：%v；本地也失败：%w", apiErr, err)
		}
		return themeSavedMsg{mode: mode, err: err}
	}
}

func (m Model) Init() tea.Cmd {
	return tea.Batch(refreshCmd(m.accounts), tickCmd(), tea.RequestBackgroundColor)
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
		return m, nil
	case tea.BackgroundColorMsg:
		if m.themeMode == themeAuto {
			m.theme = NewTheme(msg.IsDark())
			if !m.statusErr {
				m.status = "主题：自动（跟随终端）"
			}
		}
		return m, nil
	case themeSavedMsg:
		if msg.mode != m.themeMode {
			return m, nil
		}
		if msg.err != nil {
			m.statusErr = true
			m.statusDetail = msg.err.Error()
			m.status = "主题已切换，但保存失败：" + shortThemeError(msg.err)
			return m, nil
		}
		m.statusErr = false
		m.statusDetail = ""
		return m, nil
	case tickMsg:
		cmds := []tea.Cmd{tickCmd()}
		if m.confirm == nil && !m.helpOpen {
			if m.screen == ScreenLogs && !m.logsPaused && !m.loading {
				m.loading = true
				cmds = append(cmds, loadLogsCmd(m.currentAccount(), m.logsErrors))
			} else if m.screen != ScreenLogs && !m.loading {
				m.loading = true
				cmds = append(cmds, refreshCmd(m.accounts))
			}
		}
		return m, tea.Batch(cmds...)
	case refreshMsg:
		m.loading = false
		m.snap = msg.snap
		m.err = ""
		for _, err := range msg.snap.Errors {
			if err != "" {
				m.err = err
				break
			}
		}
		m.rebuildTasks()
		if m.err != "" {
			return m, discoverCmd()
		}
		return m, nil
	case discoverMsg:
		if msg.err == nil && len(msg.accounts) > 0 {
			m.accounts = msg.accounts
			m.accountIx = clamp(m.accountIx, 0, len(m.accounts)-1)
			m.loading = true
			m.rebuildTasks()
			return m, tea.Batch(refreshCmd(m.accounts), tickCmd())
		}
		return m, nil
	case detailMsg:
		if msg.account.Key == m.currentAccount().Key {
			m.detail = msg.detail
			m.detailAccount = msg.account
			m.detailIx = 0
			if msg.err != nil {
				m.err = friendlyErr(msg.err)
			}
		}
		return m, nil
	case logsMsg:
		m.loading = false
		if msg.account.Key == m.currentAccount().Key {
			oldLen := len(m.filteredLogs())
			atBottom := m.logsIx >= max(0, oldLen-m.logsPageSize())
			oldIx := m.logsIx
			m.logsAccount = msg.account
			if msg.err != nil {
				m.err = friendlyErr(msg.err)
				m.logs = nil
			} else {
				m.logs = &msg.logs
				if atBottom {
					m.logsIx = max(0, len(m.filteredLogs())-m.logsPageSize())
				} else {
					m.logsIx = clamp(oldIx, 0, max(0, len(m.filteredLogs())-1))
				}
				m.err = ""
			}
		}
		return m, nil
	case configMsg:
		if msg.account.Key == m.currentAccount().Key {
			m.configAccount = msg.account
			if msg.err != nil {
				m.err = friendlyErr(msg.err)
				m.config = nil
			} else {
				m.config = msg.config
				m.configIx = min(m.configIx, max(0, len(m.configEntries())-1))
				m.err = ""
			}
		}
		return m, nil
	case configUpdateMsg:
		m.loading = false
		if msg.account.Key == m.currentAccount().Key {
			if msg.err != nil {
				m.err = friendlyErr(msg.err)
				m.status = ""
				return m, nil
			}
			m.config = &msg.update.Config
			m.configEdit = false
			m.err = ""
			m.statusErr = false
			m.status = "配置已保存"
			if msg.update.RestartRequired {
				m.status += "，重启 daemon 后生效"
			}
		}
		return m, nil
	case actionMsg:
		m.confirm = nil
		if msg.err != nil {
			m.err = friendlyErr(msg.err)
			return m, nil
		}
		m.err = ""
		m.statusErr = false
		m.status = msg.message
		m.loading = true
		return m, tea.Batch(refreshCmd(m.accounts), loadDetailCmd(msg.account, msg.id))
	case tea.KeyPressMsg:
		return m.handleKey(msg)
	case tea.MouseClickMsg:
		return m.handleMouse(msg)
	case tea.MouseWheelMsg:
		return m.handleWheel(msg)
	case tea.MouseMotionMsg:
		return m.handleMouseMotion(msg)
	case scrollAnimMsg:
		return m.animateScroll()
	case selectionScrollMsg:
		return m.selectionScroll()
	case clipboardMsg:
		if msg.err != nil {
			m.statusErr = true
			m.status = "复制失败：" + msg.err.Error()
		} else {
			m.statusErr = false
			m.status = fmt.Sprintf("已复制 %d 行日志", msg.lines)
		}
		return m, nil
	case tea.MouseReleaseMsg:
		m.scrollDragging = false
		if m.selDragging {
			m.selDragging = false
			m.selAutoDir = 0
			m.selAutoOn = false
			if m.selActive && m.selMoved {
				return m, m.copyLogSelection()
			}
		}
		return m, nil
	}
	return m, nil
}

func (m Model) handleKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	if m.confirm != nil {
		switch msg.String() {
		case "y", "Y":
			c := *m.confirm
			m.confirm = nil
			return m, actionCmd(c)
		case "n", "N", "esc":
			m.confirm = nil
			m.status = ""
		}
		return m, nil
	}
	if m.filterMode {
		switch msg.String() {
		case "enter":
			m.filterMode = false
		case "esc":
			m.filterMode = false
			m.filter = ""
			m.rebuildTasks()
		case "backspace":
			r := []rune(m.filter)
			if len(r) > 0 {
				m.filter = string(r[:len(r)-1])
				m.rebuildTasks()
			}
		default:
			if text := msg.Key().Text; text != "" {
				m.filter += text
				m.rebuildTasks()
			}
		}
		return m, nil
	}
	if m.logsFilterMode {
		switch msg.String() {
		case "enter":
			m.logsFilterMode = false
		case "esc":
			m.logsFilterMode = false
			m.logsQuery = ""
			m.logsIx = 0
			m.clearLogSelection()
		case "backspace":
			r := []rune(m.logsQuery)
			if len(r) > 0 {
				m.logsQuery = string(r[:len(r)-1])
				m.logsIx = 0
			}
		default:
			if text := msg.Key().Text; text != "" {
				m.logsQuery += text
				m.logsIx = 0
				m.clearLogSelection()
			}
		}
		return m, nil
	}
	if m.helpOpen {
		switch msg.String() {
		case "?", "esc", "q", "enter":
			m.helpOpen = false
		}
		return m, nil
	}
	if m.paletteOpen {
		return m.handlePaletteKey(msg)
	}
	if m.configPicker {
		switch msg.String() {
		case "esc":
			m.configPicker = false
		case "up", "k":
			if m.configPickerIx > 0 {
				m.configPickerIx--
			}
		case "down", "j":
			if m.configPickerIx < len(m.configPickerValues)-1 {
				m.configPickerIx++
			}
		case "enter":
			if len(m.configPickerValues) == 0 {
				m.configPicker = false
				return m, nil
			}
			m.configDraft = m.configPickerValues[clamp(m.configPickerIx, 0, len(m.configPickerValues)-1)]
			m.configPicker = false
			m.configEdit = false
			return m.saveConfigDraft()
		}
		return m, nil
	}
	if m.configEdit {
		switch msg.String() {
		case "esc":
			m.configEdit = false
			m.err = ""
		case "enter":
			return m.saveConfigDraft()
		case "backspace":
			r := []rune(m.configDraft)
			if len(r) > 0 {
				m.configDraft = string(r[:len(r)-1])
			}
		case "ctrl+u":
			m.configDraft = ""
		default:
			if text := msg.Key().Text; text != "" {
				m.configDraft += text
			}
		}
		return m, nil
	}
	switch msg.String() {
	case "q", "ctrl+c":
		return m, tea.Quit
	case "ctrl+p", ":":
		m.paletteOpen = true
		m.paletteIx = 0
		m.paletteQuery = ""
		return m, nil
	case "?":
		m.helpOpen = true
		return m, nil
	case "v":
		m.copyMode = !m.copyMode
		if m.copyMode {
			m.status = "复制模式：鼠标拖选，按 v 退出"
		} else {
			m.status = "已退出复制模式"
		}
		return m, nil
	case "t":
		m.themeMode = nextThemeMode(m.themeMode)
		m.statusErr = false
		m.statusDetail = ""
		if m.themeMode == themeAuto {
			// 不先用猜的深色渲染，等终端回答背景色后一次切换，避免闪一下。
			m.status = "主题：自动（检测终端…）"
		} else {
			m.theme = NewTheme(m.themeMode != themeLight)
			m.status = "主题：" + m.theme.modeLabel(m.themeMode)
		}
		var client *api.Client
		if account := m.currentAccount(); account.HasRuntime {
			client = account.Client()
		}
		cmds := []tea.Cmd{saveThemeCmd(m.themeMode, client)}
		if m.themeMode == themeAuto {
			cmds = append(cmds, tea.RequestBackgroundColor)
		}
		return m, tea.Batch(cmds...)
	case "1":
		return m.switchScreen(ScreenOverview)
	case "2":
		return m.switchScreen(ScreenTasks)
	case "3":
		return m.switchScreen(ScreenConfig)
	case "4":
		return m.switchScreen(ScreenLogs)
	case "left":
		return m.stepScreen(-1)
	case "right":
		return m.stepScreen(1)
	case "tab":
		return m.stepScreen(1)
	case "[":
		m.cycleAccount(-1)
		return m.reloadForScreen()
	case "]":
		m.cycleAccount(1)
		return m.reloadForScreen()
	case "r":
		if m.detail != nil && m.detail.Status == "interrupted" {
			m.confirm = &confirmState{Kind: "retry", Account: m.detailAccount, ID: m.detail.ID, Title: m.detail.Summary}
			return m, nil
		}
		m.loading = true
		return m, tea.Batch(refreshCmd(m.accounts), m.reloadCurrentCmd())
	case "esc":
		if m.screen != ScreenOverview {
			m.screen = ScreenOverview
		}
	}
	switch m.screen {
	case ScreenOverview:
		switch msg.String() {
		case "j", "down":
			if m.accountIx < len(m.accounts)-1 {
				m.accountIx++
			}
		case "k", "up":
			if m.accountIx > 0 {
				m.accountIx--
			}
		case "enter":
			m.screen = ScreenTasks
		}
	case ScreenTasks:
		switch msg.String() {
		case "j", "down":
			if m.taskIx < len(m.tasks)-1 {
				m.taskIx++
			}
		case "k", "up":
			if m.taskIx > 0 {
				m.taskIx--
			}
		case "/":
			m.filterMode = true
		case "f":
			m.cycleStatusFilter()
		case "enter":
			if len(m.tasks) == 0 {
				return m, nil
			}
			t := m.tasks[m.taskIx]
			m.detail, m.detailAccount = nil, t.Account
			return m, loadDetailCmd(t.Account, t.Task.ID)
		}
	case ScreenLogs:
		switch msg.String() {
		case "esc":
			m.clearLogSelection()
		case "y":
			if m.selActive {
				return m, m.copyLogSelection()
			}
			return m, m.copyVisibleLogs()
		case "Y":
			return m, m.copyAllLogs()
		case "j", "down":
			m.logsIx = min(m.logsIx+1, m.maxLogsIx())
		case "k", "up":
			m.logsIx = max(0, m.logsIx-1)
		case "pgdown":
			m.logsIx = min(m.logsIx+m.logsPageSize(), m.maxLogsIx())
		case "pgup":
			m.logsIx = max(0, m.logsIx-m.logsPageSize())
		case "home":
			m.logsIx = 0
		case "end":
			m.logsIx = m.maxLogsIx()
		case "e":
			m.logsErrors = !m.logsErrors
			if m.logsErrors {
				m.logsLevel = ""
			}
			m.clearLogSelection()
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
		case "l":
			switch m.logsLevel {
			case "":
				m.logsLevel = "ERROR"
			case "ERROR":
				m.logsLevel = "WARN"
			case "WARN":
				m.logsLevel = "INFO"
			case "INFO":
				m.logsLevel = "DEBUG"
			default:
				m.logsLevel = ""
			}
			m.logsIx = 0
			m.clearLogSelection()
		case "/":
			m.logsFilterMode = true
		case "g":
			m.logsIx = 0
		case "G":
			m.logsIx = m.maxLogsIx()
		case "p":
			m.logsPaused = !m.logsPaused
		case "f":
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
		}
	case ScreenConfig:
		entries := m.configEntries()
		switch msg.String() {
		case "j", "down":
			if m.configIx < len(entries)-1 {
				m.configIx++
			}
		case "k", "up":
			if m.configIx > 0 {
				m.configIx--
			}
		case "enter", "e":
			if m.config == nil || len(entries) == 0 {
				return m, nil
			}
			entry := entries[clamp(m.configIx, 0, len(entries)-1)]
			if !entry.Editable {
				m.status = "只读字段：" + entry.Label
				return m, nil
			}
			if configIsEnum(entry.Field) {
				return m.cycleConfig(entry.Field)
			}
			if entry.Field == "agent" || entry.Field == "worker" {
				m.openConfigPicker(entry.Field)
				return m, nil
			}
			m.configEdit = true
			m.configDraft = configValue(m.config, entry.Field)
			m.err = ""
		case "r":
			return m, loadConfigCmd(m.currentAccount())
		}
	}
	if m.detail != nil {
		switch msg.String() {
		case "s":
			if m.detail.Status == "running" || m.detail.Status == "pending" {
				m.confirm = &confirmState{Kind: "stop", Account: m.detailAccount, ID: m.detail.ID, Title: m.detail.Summary}
			}
		case "r":
			if m.detail.Status == "interrupted" {
				m.confirm = &confirmState{Kind: "retry", Account: m.detailAccount, ID: m.detail.ID, Title: m.detail.Summary}
			}
		case "j", "down":
			m.detailIx++
		case "k", "up":
			if m.detailIx > 0 {
				m.detailIx--
			}
		case "pgdown":
			m.detailIx += m.bodyHeight()
		case "pgup":
			m.detailIx = max(0, m.detailIx-m.bodyHeight())
		case "home":
			m.detailIx = 0
		case "end":
			m.detailIx += 1 << 20
		case "esc":
			m.detail = nil
			m.screen = ScreenTasks
		}
	}
	return m, nil
}

type paletteItem struct {
	label string
	hint  string
	run   func(Model) (tea.Model, tea.Cmd)
}

func (m Model) paletteItems() []paletteItem {
	return []paletteItem{
		{"刷新", "重新拉取所有账号状态", func(m Model) (tea.Model, tea.Cmd) {
			m.loading = true
			return m, tea.Batch(refreshCmd(m.accounts), m.reloadCurrentCmd())
		}},
		{"总览", "打开仪表盘", func(m Model) (tea.Model, tea.Cmd) { return m.switchScreen(ScreenOverview) }},
		{"任务", "打开任务表格", func(m Model) (tea.Model, tea.Cmd) { return m.switchScreen(ScreenTasks) }},
		{"配置", "打开配置编辑", func(m Model) (tea.Model, tea.Cmd) { return m.switchScreen(ScreenConfig) }},
		{"日志", "打开日志", func(m Model) (tea.Model, tea.Cmd) { return m.switchScreen(ScreenLogs) }},
		{"筛选任务", "按 ID/账号/agent/摘要筛选", func(m Model) (tea.Model, tea.Cmd) {
			m.screen = ScreenTasks
			m.filterMode = true
			return m, nil
		}},
		{"清除筛选", "显示全部任务", func(m Model) (tea.Model, tea.Cmd) {
			m.filter = ""
			m.rebuildTasks()
			return m, nil
		}},
		{"停止当前任务", "停止运行中或待开始的任务", func(m Model) (tea.Model, tea.Cmd) {
			if m.detail == nil || (m.detail.Status != "running" && m.detail.Status != "pending") {
				m.status = "当前没有可停止的任务"
				return m, nil
			}
			m.confirm = &confirmState{Kind: "stop", Account: m.detailAccount, ID: m.detail.ID, Title: m.detail.Summary}
			return m, nil
		}},
		{"重试当前任务", "重新注入中断任务", func(m Model) (tea.Model, tea.Cmd) {
			if m.detail == nil || m.detail.Status != "interrupted" {
				m.status = "当前没有可重试的任务"
				return m, nil
			}
			m.confirm = &confirmState{Kind: "retry", Account: m.detailAccount, ID: m.detail.ID, Title: m.detail.Summary}
			return m, nil
		}},
		{"只看错误日志", "日志页切换错误过滤", func(m Model) (tea.Model, tea.Cmd) {
			m.screen = ScreenLogs
			m.logsErrors = true
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), true)
		}},
		{"全部日志", "日志页显示所有等级", func(m Model) (tea.Model, tea.Cmd) {
			m.screen = ScreenLogs
			m.logsErrors = false
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), false)
		}},
		{"暂停日志", "暂停/继续自动刷新", func(m Model) (tea.Model, tea.Cmd) {
			m.screen = ScreenLogs
			m.logsPaused = !m.logsPaused
			return m, nil
		}},
		{"上一个账号", "切换到前一个账号", func(m Model) (tea.Model, tea.Cmd) {
			m.cycleAccount(-1)
			return m.reloadForScreen()
		}},
		{"下一个账号", "切换到后一个账号", func(m Model) (tea.Model, tea.Cmd) {
			m.cycleAccount(1)
			return m.reloadForScreen()
		}},
		{"帮助", "打开快捷键说明", func(m Model) (tea.Model, tea.Cmd) {
			m.helpOpen = true
			return m, nil
		}},
		{"退出", "关闭 TUI", func(m Model) (tea.Model, tea.Cmd) { return m, tea.Quit }},
	}
}

func (m Model) filteredPalette() []paletteItem {
	q := strings.ToLower(strings.TrimSpace(m.paletteQuery))
	if q == "" {
		return m.paletteItems()
	}
	out := make([]paletteItem, 0)
	for _, item := range m.paletteItems() {
		if strings.Contains(strings.ToLower(item.label+" "+item.hint), q) {
			out = append(out, item)
		}
	}
	return out
}

func (m Model) handlePaletteKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	items := m.filteredPalette()
	switch msg.String() {
	case "esc":
		m.paletteOpen = false
		m.paletteQuery = ""
		return m, nil
	case "up":
		if m.paletteIx > 0 {
			m.paletteIx--
		}
		return m, nil
	case "down":
		if m.paletteIx < len(items)-1 {
			m.paletteIx++
		}
		return m, nil
	case "enter":
		if len(items) == 0 {
			return m, nil
		}
		item := items[min(m.paletteIx, len(items)-1)]
		m.paletteOpen = false
		m.paletteQuery = ""
		return item.run(m)
	case "backspace":
		r := []rune(m.paletteQuery)
		if len(r) > 0 {
			m.paletteQuery = string(r[:len(r)-1])
			m.paletteIx = 0
		}
		return m, nil
	default:
		if text := msg.Key().Text; text != "" {
			m.paletteQuery += text
			m.paletteIx = 0
		}
		return m, nil
	}
}

func (m Model) switchScreen(screen Screen) (tea.Model, tea.Cmd) {
	m.clearLogSelection()
	m.detail = nil
	if m.screen == screen {
		return m, nil
	}
	m.screen = screen
	switch screen {
	case ScreenLogs:
		m.logs = nil
		m.loading = true
		return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
	case ScreenConfig:
		m.config = nil
		return m, loadConfigCmd(m.currentAccount())
	}
	return m, nil
}

func (m Model) stepScreen(delta int) (tea.Model, tea.Cmd) {
	order := []Screen{ScreenOverview, ScreenTasks, ScreenConfig, ScreenLogs}
	ix := 0
	for i, s := range order {
		if s == m.screen {
			ix = i
			break
		}
	}
	ix = (ix + delta + len(order)) % len(order)
	return m.switchScreen(order[ix])
}

func (m Model) handleMouse(msg tea.MouseClickMsg) (tea.Model, tea.Cmd) {
	if msg.Button != tea.MouseLeft {
		return m, nil
	}
	if msg.Y == m.navRow() {
		for _, hit := range navHits(m.width) {
			if msg.X >= hit.start && msg.X < hit.end {
				return m.switchScreen(hit.screen)
			}
		}
	}
	if m.screen == ScreenTasks && msg.Y == m.taskChipsRow() {
		x := 0
		for _, chip := range m.taskFilterOptions() {
			label := fmt.Sprintf(" %s %d ", chip.Label, chip.Count)
			if msg.X >= x && msg.X < x+runewidth.StringWidth(label) {
				m.statusFilter = chip.Key
				m.rebuildTasks()
				return m, nil
			}
			x += runewidth.StringWidth(label) + 1
		}
	}
	if m.screen == ScreenLogs && msg.Y == m.logsChipsRow() {
		x := 0
		for _, label := range []string{" 全部 ", " ERROR ", " WARN ", " INFO ", " DEBUG "} {
			if msg.X >= x && msg.X < x+runewidth.StringWidth(label) {
				level := strings.TrimSpace(label)
				if level == "全部" {
					level = ""
				}
				m.logsLevel = level
				m.logsIx = 0
				return m, nil
			}
			x += runewidth.StringWidth(label) + 1
		}
	}
	if m.screen == ScreenLogs && msg.X >= m.width-1 && msg.Y >= m.logsContentTop() {
		// 点击滚动条只开始拖动，不直接跳转。鼠标坐标和内容行之间存在
		// 一行偏差，点击跳转会让当前位置向上跳一格。
		m.scrollDragging = true
		m.scrollStartY = msg.Y
		m.scrollStartIx = m.logsIx
		m.scrollTarget = m.logsIx
		return m, nil
	}
	if m.screen == ScreenLogs && msg.Y >= m.logsContentTop() && msg.Y < m.logsContentTop()+m.logsPageSize() && msg.X < m.width-1 {
		idx, row := m.logPointAtY(msg.Y)
		col := clamp(msg.X, 0, max(0, m.width-3))
		m.selActive = true
		m.selStart, m.selStartRow, m.selStartCol = idx, row, col
		m.selEnd, m.selEndRow, m.selEndCol = idx, row, col
		m.selLastCol = col
		m.selPending = true
		m.selDragging = true
		m.selMoved = false
		m.selAutoDir = 0
		m.selAutoOn = false
		return m, nil
	}
	return m, nil
}

func (m Model) logsContentTop() int {
	return m.bodyTop() + 5
}

func (m *Model) clearLogSelection() {
	m.selActive = false
	m.selDragging = false
	m.selMoved = false
	m.selAutoDir = 0
	m.selAutoOn = false
	m.selStartRow, m.selEndRow = 0, 0
	m.selStartCol, m.selEndCol = 0, 0
	m.selLastCol = 0
	m.selPending = false
}

type selectionScrollMsg struct{}

func selectionScrollCmd() tea.Cmd {
	return tea.Tick(60*time.Millisecond, func(time.Time) tea.Msg { return selectionScrollMsg{} })
}

func (m Model) selectionScroll() (tea.Model, tea.Cmd) {
	if !m.selDragging || !m.selActive || m.selAutoDir == 0 || m.screen != ScreenLogs {
		m.selAutoOn = false
		return m, nil
	}
	next := clamp(m.logsIx+m.selAutoDir, 0, m.maxLogsIx())
	if next == m.logsIx {
		m.selAutoOn = false
		return m, nil
	}
	m.logsIx = next
	if m.selAutoDir < 0 {
		if idx, row := m.logPointAtY(m.logsContentTop()); true {
			m.selEnd, m.selEndRow, m.selEndCol = idx, row, m.selLastCol
		}
	} else {
		if idx, row := m.logPointAtY(m.logsContentTop() + m.logsPageSize() - 1); true {
			m.selEnd, m.selEndRow, m.selEndCol = idx, row, m.selLastCol
		}
	}
	m.selMoved = true
	return m, selectionScrollCmd()
}

func (m Model) copyLogSelection() tea.Cmd {
	text, lines := m.copySelectionText()
	if lines == 0 {
		return nil
	}
	return copyTextCmd(text, lines)
}
func (m Model) copyVisibleLogs() tea.Cmd {
	logs := m.filteredLogs()
	if len(logs) == 0 {
		return nil
	}
	start := clamp(m.logsIx, 0, len(logs)-1)
	end := min(start+m.logsPageSize(), len(logs))
	return copyTextCmd(strings.Join(logs[start:end], "\n"), end-start)
}

func (m Model) copyAllLogs() tea.Cmd {
	logs := m.filteredLogs()
	if len(logs) == 0 {
		return nil
	}
	return copyTextCmd(strings.Join(logs, "\n"), len(logs))
}

func (m Model) handleMouseMotion(msg tea.MouseMotionMsg) (tea.Model, tea.Cmd) {
	if m.selDragging && m.screen == ScreenLogs {
		idx, row := m.logPointAtY(msg.Y)
		col := clamp(msg.X, 0, max(0, m.width-3))
		if idx != m.selEnd || row != m.selEndRow || col != m.selEndCol {
			m.selEnd, m.selEndRow, m.selEndCol = idx, row, col
			m.selPending = false
			m.selMoved = true
		}
		m.selLastCol = col
		m.selAutoDir = 0
		if msg.Y <= m.logsContentTop()+1 {
			m.selAutoDir = -1
		} else if msg.Y >= m.logsContentTop()+m.logsPageSize()-2 {
			m.selAutoDir = 1
		}
		if m.selAutoDir != 0 && !m.selAutoOn {
			m.selAutoOn = true
			return m, selectionScrollCmd()
		}
		if m.selAutoDir == 0 {
			m.selAutoOn = false
		}
		return m, nil
	}
	if !m.scrollDragging || m.screen != ScreenLogs {
		return m, nil
	}
	total := len(m.filteredLogs())
	visible := m.logsPageSize()
	maxIx := max(0, total-visible)
	if maxIx == 0 {
		return m, nil
	}
	line := msg.Y - m.logsContentTop()
	if line < 0 {
		line = 0
	}
	if line >= visible {
		line = visible - 1
	}
	m.scrollTarget = clamp(line*maxIx/max(1, visible-1), 0, maxIx)
	if m.scrollTarget == m.logsIx {
		m.scrollAnimating = false
		return m, nil
	}
	if !m.scrollAnimating {
		m.scrollAnimating = true
		return m, scrollAnimCmd()
	}
	return m, nil
}

type scrollAnimMsg struct{}

func scrollAnimCmd() tea.Cmd {
	return tea.Tick(16*time.Millisecond, func(time.Time) tea.Msg { return scrollAnimMsg{} })
}

// animateScroll 每次最多走四分之一，把拖动时的整段跳跃拆成几帧，
// 否则终端一格鼠标事件就会让滚动条瞬移，顿挫感很强。
func (m Model) animateScroll() (tea.Model, tea.Cmd) {
	if m.screen != ScreenLogs || m.logsIx == m.scrollTarget {
		m.scrollAnimating = false
		return m, nil
	}
	delta := m.scrollTarget - m.logsIx
	step := delta / 4
	if step == 0 {
		if delta > 0 {
			step = 1
		} else {
			step = -1
		}
	}
	m.logsIx = clamp(m.logsIx+step, 0, m.maxLogsIx())
	return m, scrollAnimCmd()
}

func (m Model) handleWheel(msg tea.MouseWheelMsg) (tea.Model, tea.Cmd) {
	delta := 0
	switch msg.Button {
	case tea.MouseWheelUp:
		delta = -3
	case tea.MouseWheelDown:
		delta = 3
	}
	if delta == 0 {
		return m, nil
	}
	if m.screen == ScreenLogs && m.logs != nil {
		m.logsIx = clamp(m.logsIx+delta, 0, m.maxLogsIx())
		m.scrollTarget = m.logsIx
		m.scrollAnimating = false
	} else if m.detail != nil {
		m.detailIx = max(0, m.detailIx+delta)
	} else if m.screen == ScreenTasks {
		m.taskIx = clamp(m.taskIx+delta, 0, max(0, len(m.tasks)-1))
	} else if m.screen == ScreenOverview {
		m.setAccount(m.accountIx + delta)
	}
	return m, nil
}

func (m *Model) cycleAccount(delta int) {
	if len(m.accounts) == 0 {
		return
	}
	m.setAccount((m.accountIx + delta + len(m.accounts)) % len(m.accounts))
}

func (m *Model) setAccount(index int) {
	m.accountIx = clamp(index, 0, max(0, len(m.accounts)-1))
	m.detail = nil
	m.detailAccount = api.Account{}
	m.detailIx = 0
	m.config = nil
	m.configEdit = false
	m.configPicker = false
	m.logs = nil
	m.logsIx = 0
	m.clearLogSelection()
	m.err = ""
}

func (m Model) currentAccount() api.Account {
	if len(m.accounts) == 0 {
		return api.Account{}
	}
	if m.accountIx < 0 || m.accountIx >= len(m.accounts) {
		return m.accounts[0]
	}
	return m.accounts[m.accountIx]
}

func (m Model) reloadCurrentCmd() tea.Cmd {
	switch m.screen {
	case ScreenLogs:
		return loadLogsCmd(m.currentAccount(), m.logsErrors)
	case ScreenConfig:
		return loadConfigCmd(m.currentAccount())
	}
	return nil
}

func (m Model) reloadForScreen() (tea.Model, tea.Cmd) {
	switch m.screen {
	case ScreenLogs:
		m.loading = true
		return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
	case ScreenConfig:
		return m, loadConfigCmd(m.currentAccount())
	}
	return m, nil
}

type taskFilterOption struct {
	Key   string
	Label string
	Count int
}

func (m Model) taskFilterOptions() []taskFilterOption {
	total, running, waiting, interrupted, onComputer := 0, 0, 0, 0, 0
	for _, acc := range m.accounts {
		for _, task := range m.snap.Tasks[acc.Key] {
			total++
			switch task.Status {
			case "running":
				running++
			case "waiting":
				waiting++
			case "interrupted":
				interrupted++
			case "on_computer":
				onComputer++
			}
		}
	}
	return []taskFilterOption{
		{"", "全部", total},
		{"running", "运行", running},
		{"waiting", "等你", waiting},
		{"interrupted", "待继续", interrupted},
		{"on_computer", "待电脑", onComputer},
	}
}

func (m *Model) cycleStatusFilter() {
	switch m.statusFilter {
	case "":
		m.statusFilter = "running"
	case "running":
		m.statusFilter = "waiting"
	case "waiting":
		m.statusFilter = "interrupted"
	case "interrupted":
		m.statusFilter = "on_computer"
	default:
		m.statusFilter = ""
	}
	m.rebuildTasks()
}

func (m *Model) rebuildTasks() {
	all := make([]taskItem, 0)
	for _, acc := range m.accounts {
		for _, t := range m.snap.Tasks[acc.Key] {
			if m.statusFilter != "" && t.Status != m.statusFilter {
				continue
			}
			if m.filter != "" && !matches(t, acc, m.filter) {
				continue
			}
			all = append(all, taskItem{Account: acc, Task: t})
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].Task.StartedAt != all[j].Task.StartedAt {
			return all[i].Task.StartedAt > all[j].Task.StartedAt
		}
		return all[i].Task.ID > all[j].Task.ID
	})
	m.tasks = all
	m.taskIx = clamp(m.taskIx, 0, max(0, len(all)-1))
}

func matches(t api.Task, acc api.Account, q string) bool {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return true
	}
	hay := strings.ToLower(fmt.Sprintf("%d %s %s %s %s", t.ID, acc.Key, acc.Label, t.Agent, t.Summary))
	return strings.Contains(hay, q)
}

func (m Model) bodyHeight() int {
	h := m.height - m.bodyTop() - 2
	if h < 4 {
		h = 4
	}
	return h
}

func (m Model) logsPageSize() int {
	return max(3, m.bodyHeight()-5)
}

func (m Model) filteredLogs() []string {
	if m.logs == nil {
		return nil
	}
	level := strings.ToUpper(strings.TrimSpace(m.logsLevel))
	if m.logsErrors {
		level = ""
	}
	query := strings.ToLower(strings.TrimSpace(m.logsQuery))
	out := make([]string, 0, len(m.logs.Shown))
	for _, raw := range m.logs.Shown {
		p := parseLogLine(raw)
		if level != "" && p.level != level {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(raw), query) {
			continue
		}
		out = append(out, raw)
	}
	return out
}

func (m Model) maxLogsIx() int {
	logs := m.filteredLogs()
	if len(logs) == 0 {
		return 0
	}
	return max(0, len(logs)-m.logsPageSize())
}

func discoverCmd() tea.Cmd {
	return func() tea.Msg {
		root, err := api.Root()
		if err != nil {
			return discoverMsg{err: err}
		}
		accounts, err := api.Discover(root)
		return discoverMsg{accounts: accounts, err: err}
	}
}

func refreshCmd(accounts []api.Account) tea.Cmd {
	return func() tea.Msg {
		snap := snapshot{
			Overviews: map[string]api.Overview{},
			Tasks:     map[string][]api.Task{},
			Errors:    map[string]string{},
			FetchedAt: time.Now(),
		}
		var wg sync.WaitGroup
		var mu sync.Mutex
		for _, acc := range accounts {
			if !acc.HasRuntime {
				snap.Errors[acc.Key] = acc.DiscoveryErr
				continue
			}
			wg.Add(1)
			go func(acc api.Account) {
				defer wg.Done()
				ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				defer cancel()
				ov, err := acc.Client().Overview(ctx)
				if err != nil {
					mu.Lock()
					snap.Errors[acc.Key] = friendlyErr(err)
					mu.Unlock()
					return
				}
				tasks, err := acc.Client().Tasks(ctx)
				if err != nil {
					mu.Lock()
					snap.Errors[acc.Key] = friendlyErr(err)
					mu.Unlock()
					return
				}
				mu.Lock()
				snap.Overviews[acc.Key] = ov
				snap.Tasks[acc.Key] = tasks
				mu.Unlock()
			}(acc)
		}
		wg.Wait()
		return refreshMsg{snap: snap}
	}
}

func loadDetailCmd(acc api.Account, id int) tea.Cmd {
	return func() tea.Msg {
		if !acc.HasRuntime {
			return detailMsg{account: acc, err: fmt.Errorf("%s", acc.DiscoveryErr)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		d, err := acc.Client().TaskDetail(ctx, id)
		if err != nil {
			return detailMsg{account: acc, err: err}
		}
		return detailMsg{account: acc, detail: &d}
	}
}

func loadLogsCmd(acc api.Account, errorsOnly bool) tea.Cmd {
	return func() tea.Msg {
		if !acc.HasRuntime {
			return logsMsg{account: acc, err: fmt.Errorf("%s", acc.DiscoveryErr)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		l, err := acc.Client().Logs(ctx, 400, errorsOnly)
		return logsMsg{account: acc, logs: l, err: err}
	}
}

type configEntry struct {
	Group    string
	Field    string
	Label    string
	Value    string
	Editable bool
}

func (m Model) configEntries() []configEntry {
	c := m.config
	if c == nil {
		return nil
	}
	mcp := "停止"
	if c.ControlMCP.Running {
		mcp = "运行中 : " + port(c.ControlMCP.Port)
	}
	entries := []configEntry{
		{"大脑", "agent", "agent", valueOr(str(c.Brain.Agent)), true},
		{"大脑", "model", "model", valueOr(str(c.Brain.Model)), true},
		{"大脑", "worker", "worker agent", valueOr(str(c.Brain.WorkerAgent)), true},
		{"大脑", "workerModel", "worker model", valueOr(str(c.Brain.WorkerModel)), false},
		{"微信", "replyStyle", "replyStyle", valueOr(str(c.WeChat.ReplyStyle)), true},
		{"微信", "delegation", "delegation", valueOr(c.WeChat.Delegation), true},
		{"运行", "homeMode", "homeMode", valueOr(c.HomeMode), true},
		{"运行", "dataDir", "数据目录", c.DataDir, false},
		{"运行", "daemonPid", "daemon pid", fmt.Sprint(m.configAccount.Runtime.PID), false},
		{"运行", "uiPort", "UI API 端口", fmt.Sprint(m.configAccount.Runtime.Port), false},
		{"运行", "controlMcp", "control MCP", mcp, false},
		{"文件", "brainFile", "brain.json", c.Files.Brain, false},
		{"文件", "wechatFile", "wechat-settings.json", c.Files.WeChat, false},
		{"文件", "runtimeFile", "runtime.json", c.Files.HomeMode, false},
		{"文件", "controlFile", "control-mcp.json", filepath.Join(c.DataDir, "control-mcp.json"), false},
		{"文件", "uiFile", "ui.json", filepath.Join(c.DataDir, "ui.json"), false},
		{"文件", "logFile", "daemon.log", filepath.Join(c.DataDir, "daemon.log"), false},
	}
	return entries
}

func (m *Model) openConfigPicker(field string) {
	values := []string{"auto"}
	seen := map[string]bool{"auto": true}
	if m.config != nil {
		for _, v := range m.config.Agents {
			if v != "" && !seen[v] {
				values = append(values, v)
				seen[v] = true
			}
		}
	}
	current := ""
	if m.config != nil {
		current = configValue(m.config, field)
	}
	if current != "" && !seen[current] {
		values = append(values, current)
	}
	m.configPickerValues = values
	m.configPickerIx = 0
	for i, v := range values {
		if v == current {
			m.configPickerIx = i
			break
		}
	}
	m.configPicker = true
	m.configPickerTitle = field
}

func configFields() []string {
	return []string{"agent", "model", "worker", "replyStyle", "delegation", "homeMode"}
}

func configIsEnum(field string) bool {
	return field == "replyStyle" || field == "delegation" || field == "homeMode"
}

func configValue(c *api.Config, field string) string {
	switch field {
	case "agent":
		return str(c.Brain.Agent)
	case "model":
		return str(c.Brain.Model)
	case "worker":
		return str(c.Brain.WorkerAgent)
	case "workerModel":
		return str(c.Brain.WorkerModel)
	case "replyStyle":
		return str(c.WeChat.ReplyStyle)
	case "delegation":
		return c.WeChat.Delegation
	case "homeMode":
		return c.HomeMode
	}
	return ""
}

func (m Model) saveConfigDraft() (tea.Model, tea.Cmd) {
	if m.config == nil {
		m.configEdit = false
		return m, nil
	}
	entries := m.configEntries()
	if len(entries) == 0 {
		m.configEdit = false
		return m, nil
	}
	field := entries[clamp(m.configIx, 0, len(entries)-1)].Field
	value := strings.TrimSpace(m.configDraft)
	patch := api.ConfigPatch{}
	switch field {
	case "agent":
		patch["agent"] = value
	case "model":
		if value == "" {
			patch["model"] = nil
		} else {
			patch["model"] = value
		}
	case "worker":
		if value == "" {
			patch["workerAgent"] = nil
		} else {
			patch["workerAgent"] = value
		}
	}
	m.configEdit = false
	m.loading = true
	return m, saveConfigCmd(m.configAccount, patch)
}

func (m Model) cycleConfig(field string) (tea.Model, tea.Cmd) {
	if m.config == nil {
		return m, nil
	}
	patch := api.ConfigPatch{}
	switch field {
	case "replyStyle":
		if m.config.WeChat.ReplyStyle != nil {
			patch["replyStyle"] = nil
		} else {
			patch["replyStyle"] = "concise"
		}
	case "delegation":
		if m.config.WeChat.Delegation == "auto" {
			patch["delegation"] = "off"
		} else {
			patch["delegation"] = "auto"
		}
	case "homeMode":
		if m.config.HomeMode == "direct" {
			patch["homeMode"] = "managed"
		} else {
			patch["homeMode"] = "direct"
		}
	default:
		return m, nil
	}
	m.loading = true
	return m, saveConfigCmd(m.configAccount, patch)
}

func saveConfigCmd(acc api.Account, patch api.ConfigPatch) tea.Cmd {
	return func() tea.Msg {
		if acc.DiscoveryErr != "" {
			return configUpdateMsg{account: acc, err: fmt.Errorf("%s", acc.DiscoveryErr)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		update, err := acc.Client().UpdateConfig(ctx, patch)
		return configUpdateMsg{account: acc, update: update, err: err}
	}
}

func loadConfigCmd(acc api.Account) tea.Cmd {
	return func() tea.Msg {
		if !acc.HasRuntime {
			return configMsg{account: acc, err: fmt.Errorf("%s", acc.DiscoveryErr)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		c, err := acc.Client().Config(ctx)
		return configMsg{account: acc, config: &c, err: err}
	}
}

func actionCmd(c confirmState) tea.Cmd {
	return func() tea.Msg {
		if !c.Account.HasRuntime {
			return actionMsg{kind: c.Kind, account: c.Account, id: c.ID, err: fmt.Errorf("%s", c.Account.DiscoveryErr)}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		var (
			res api.Action
			err error
		)
		if c.Kind == "retry" {
			res, err = c.Account.Client().RetryTask(ctx, c.ID)
		} else {
			res, err = c.Account.Client().StopTask(ctx, c.ID)
		}
		return actionMsg{kind: c.Kind, account: c.Account, id: c.ID, message: res.Message, err: err}
	}
}

func tickCmd() tea.Cmd {
	return tea.Tick(time.Second, func(t time.Time) tea.Msg { return tickMsg(t) })
}

func friendlyErr(err error) string {
	if err == nil {
		return ""
	}
	if apiErr, ok := err.(*api.Error); ok {
		return apiErr.Message
	}
	msg := err.Error()
	if strings.Contains(msg, "connection refused") || strings.Contains(msg, "connectex") || strings.Contains(msg, "actively refused") {
		return "连不上 daemon（可能没启动）"
	}
	if strings.Contains(msg, "context deadline exceeded") {
		return "daemon 响应超时"
	}
	return msg
}

func clamp(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func shortThemeError(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "Access is denied"):
		return "没有写入权限（TUI 可能在沙箱里运行，按 ? 看详情）"
	case strings.Contains(msg, "no such file"):
		return "配置目录不存在（按 ? 看详情）"
	}
	return cut(msg, 72)
}
