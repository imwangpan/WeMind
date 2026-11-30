# @wemind/wechat-mcp

> 基于 **MCP（Model Context Protocol）** 的微信 Bot server——让任何兼容 MCP 的 AI 客户端通过**个人微信**收发消息。底层走腾讯官方 **iLink / 微信 ClawBot** 通道。

已发布到 npm；MCP 客户端通过 `npx -y @wemind/wechat-mcp` 按需拉起，无需预先安装。要求 **Node.js >= 24.11**。

## 接入

Claude Desktop、Cursor 等客户端（`mcpServers` 结构）：

```json
{
  "mcpServers": {
    "wechat": {
      "command": "npx",
      "args": ["-y", "@wemind/wechat-mcp"]
    }
  }
}
```

OpenCode（`opencode.json`，server 定义在 `mcp.servers` 下）：

```json
{
  "mcp": {
    "servers": {
      "wechat": {
        "type": "local",
        "command": ["npx", "-y", "@wemind/wechat-mcp"]
      }
    }
  }
}
```

若已 `npm i -g @wemind/wechat-mcp`，把 `command` 换成 `wemind-mcp`（Windows 为 `wemind-mcp.cmd`）。GUI 客户端启动时的 PATH 常不含 npm 全局 bin；报 `spawn ENOENT` 时用 `npm prefix -g` 查前缀，把 `command` 写成 `<前缀>/bin/wemind-mcp`（Windows 是 `<前缀>\wemind-mcp.cmd`）的绝对路径，或继续用 `npx`。

## 工具

| 工具                  | 说明                                                          |
| --------------------- | ------------------------------------------------------------- |
| `login_qrcode`        | 取登录二维码（URL、PNG 文件、终端文本三种形式）               |
| `check_qrcode_status` | 查扫码状态，`confirmed` 即登录成功                            |
| `logout`              | 登出并清除凭证                                                |
| `get_messages`        | 长轮询收消息；`wait=true` 阻塞到有新消息（最长 7 天）         |
| `send_text_message`   | 发文本；`state="generating"` 发进度，默认 `finish` 发最终答复 |
| `send_typing`         | 显示 / 取消「对方正在输入…」                                  |

`send_text_message` 遇到会话过期（`-14`）会暂停这个账号，提示重新登录。

`get_messages` 对图片、视频、文件只返回**占位符**，语音带微信自带转写；需要真实媒体请用 daemon 形态。`timeout` 默认 10 秒、范围 1–60 秒，`wait=true` 时忽略。返回的 `message_id` 是 uint64 字符串，按不透明 ID 使用，不要转成 `Number`。同一批重复投递由 `state.json` 最近 200 条 `seenMessageIds` 去重。

典型流程：`login_qrcode` → 扫码 → `check_qrcode_status` 到 `confirmed` → `get_messages(wait=true)` → `send_typing` → `send_text_message` → `send_typing` 取消。每次 `send_text_message` 就是一条独立微信消息（进度与最终答复分开算）。

## 注意

- ⚠️ **同一个 bot token 只能有一个程序收消息**：本 server 与 [`@wemind/cli`](https://www.npmjs.com/package/@wemind/cli) 的 daemon 二选一。
- `get_messages` 只返回**登录者**或 `allowFrom.json` 白名单内的消息；这是兜底鉴权，不是权限配置入口。
- 凭证在 `~/.wemind/<account>/account.json`；**Windows 下为明文**，请用文件夹权限或磁盘加密。标准目录登录成功后会登记进 `~/.wemind/accounts.json`，`wemind list` / `start` 可见；自定义 `WECHAT_DATA_DIR` 不登记。
- iLink **不能主动发起对话**，只能在收到用户消息的会话上下文内回复。
- 这是腾讯新开放的插件通道，官方保留随时停服的权利；需较新微信客户端并启用 ClawBot 插件。

## License

MIT
