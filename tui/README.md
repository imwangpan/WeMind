# wemind-tui

WeMind 的本机 TUI 运维面板。它只读 `~/.wemind/accounts.json` 和每个账号的 `ui.json`，通过 daemon 的 `/api/v1` 取数据；不直接读任务/日志文件，也不接管微信连接。

## 构建

```bash
cd tui
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o wemind-tui.exe ./cmd/wemind-tui
```

## 运行

```bash
./wemind-tui.exe
```

`WEMIND_HOME` 可覆盖 WeMind 根目录，默认 `~/.wemind`。

## 快捷键

`1`-`4` 切换页面，`j/k` 移动，`enter` 打开任务详情，`[`/`]` 切换账号，`s` 停止任务，`r` 重试中断任务，`?` 帮助，`q` 退出。停止/重试会二次确认。

TUI 目前是独立二进制；`wemind tui` 命令、按需安装和平台包在后续分发阶段接入。
