package ui

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"

	"github.com/imwangpan/WeMind/tui/internal/api"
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

	detail        *api.TaskDetail
	detailAccount api.Account
	logs          *api.Logs
	logsAccount   api.Account
	config        *api.Config
	configAccount api.Account

	confirm    *confirmState
	filter     string
	filterMode bool
	logsErrors bool
	logsPaused bool
	helpOpen   bool

	loading bool
	status  string
	err     string
}

type refreshMsg struct {
	snap snapshot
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
	return m
}

func (m Model) Init() tea.Cmd {
	return tea.Batch(refreshCmd(m.accounts), tickCmd())
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width, m.height = msg.Width, msg.Height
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
		m.rebuildTasks()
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
			m.logsAccount = msg.account
			if msg.err != nil {
				m.err = friendlyErr(msg.err)
				m.logs = nil
			} else {
				m.logs = &msg.logs
				m.logsIx = max(0, len(msg.logs.Shown)-m.bodyHeight())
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
				m.err = ""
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
		m.status = msg.message
		m.loading = true
		return m, tea.Batch(refreshCmd(m.accounts), loadDetailCmd(msg.account, msg.id))
	case tea.KeyPressMsg:
		return m.handleKey(msg)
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
	if m.helpOpen {
		switch msg.String() {
		case "?", "esc", "q", "enter":
			m.helpOpen = false
		}
		return m, nil
	}
	switch msg.String() {
	case "q", "ctrl+c":
		return m, tea.Quit
	case "?":
		m.helpOpen = true
		return m, nil
	case "1":
		m.detail, m.screen = nil, ScreenOverview
	case "2":
		m.detail, m.screen = nil, ScreenTasks
	case "3":
		m.detail, m.screen, m.logs = nil, ScreenLogs, nil
		m.loading = true
		return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
	case "4":
		m.detail, m.screen, m.config = nil, ScreenConfig, nil
		return m, loadConfigCmd(m.currentAccount())
	case "tab":
		if m.screen < ScreenConfig {
			m.screen++
			if m.screen == ScreenLogs {
				m.logs = nil
				m.loading = true
				return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
			}
			if m.screen == ScreenConfig {
				m.config = nil
				return m, loadConfigCmd(m.currentAccount())
			}
		}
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
		case "j", "down":
			m.logsIx = min(m.logsIx+1, m.maxLogsIx())
		case "k", "up":
			m.logsIx = max(0, m.logsIx-1)
		case "e":
			m.logsErrors = !m.logsErrors
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
		case "p":
			m.logsPaused = !m.logsPaused
		case "f":
			m.loading = true
			return m, loadLogsCmd(m.currentAccount(), m.logsErrors)
		}
	case ScreenConfig:
		if msg.String() == "r" {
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
		case "esc":
			m.detail = nil
			m.screen = ScreenTasks
		}
	}
	return m, nil
}

func (m *Model) cycleAccount(delta int) {
	if len(m.accounts) == 0 {
		return
	}
	m.accountIx = (m.accountIx + delta + len(m.accounts)) % len(m.accounts)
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

func (m *Model) rebuildTasks() {
	all := make([]taskItem, 0)
	for _, acc := range m.accounts {
		for _, t := range m.snap.Tasks[acc.Key] {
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
	h := m.height - 8
	if h < 4 {
		h = 4
	}
	return h
}

func (m Model) maxLogsIx() int {
	if m.logs == nil {
		return 0
	}
	return max(0, len(m.logs.Shown)-m.bodyHeight())
}

func refreshCmd(accounts []api.Account) tea.Cmd {
	return func() tea.Msg {
		snap := snapshot{
			Overviews: map[string]api.Overview{},
			Tasks:     map[string][]api.Task{},
			Errors:    map[string]string{},
			FetchedAt: time.Now(),
		}
		for _, acc := range accounts {
			if !acc.HasRuntime {
				snap.Errors[acc.Key] = acc.DiscoveryErr
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			ov, err := acc.Client().Overview(ctx)
			if err != nil {
				cancel()
				snap.Errors[acc.Key] = friendlyErr(err)
				continue
			}
			tasks, err := acc.Client().Tasks(ctx)
			cancel()
			if err != nil {
				snap.Errors[acc.Key] = friendlyErr(err)
				continue
			}
			snap.Overviews[acc.Key] = ov
			snap.Tasks[acc.Key] = tasks
		}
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
