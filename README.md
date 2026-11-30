# WeMind

> _Your AI mind, reachable on WeChat. —— 你的 AI 大脑，在微信上随时可达。_

WeMind 把**个人微信**变成 AI agent 的输入输出通道：你给它发消息，它调用本机的 AI agent 处理，再把结果发回微信。底层走腾讯官方的 **iLink / 微信 ClawBot** 通道，不是逆向协议。

对外有两种形态，**二选一**：

| 形态            | 安装                          | 谁生成回复                                                    | 适合                                 |
| --------------- | ----------------------------- | ------------------------------------------------------------- | ------------------------------------ |
| **MCP Server**  | `npm i -g @wemind/wechat-mcp` | 你的 MCP 客户端（Claude Desktop / Cursor / OpenCode / Kiro…） | 已有 AI 客户端，想让它顺手收发微信   |
| **常驻 daemon** | `npm i -g @wemind/cli`        | daemon 自己调一个常驻 ACP agent                               | 想要 7×24 自动回复、远程任务、多账号 |

> ⚠️ **同一个 bot token 同时只能有一个程序收消息**：两种形态不能同时跑，否则会互相抢消息或重复回复。
>
> ⚠️ **包名 ≠ 命令名**：装 `@wemind/cli`，命令是 `wemind`；临时运行要写 `npx -y @wemind/cli`，不能写 `npx wemind`。

## 3 分钟上手（常驻助手）

```bash
npm i -g @wemind/cli                # 需要 Node.js >= 24.11
wemind login --label 工作号 --start # 扫码登录，并顺带启动常驻
wemind list                         # 看账号、运行状态、当前大脑
wemind brain check                  # 验证大脑能完成 ACP 握手
```

之后在微信里给这个 bot 发一句话，就会收到回复。`brain check` 不过就先按提示装/选 agent，别急着发消息。看日志用 `wemind log`；开机自启用 `wemind autostart install`。完整步骤见 [新手教程](docs/使用指南/新手教程.md)。

## 接入 MCP 客户端

在 Claude Desktop 的 `claude_desktop_config.json` 中加：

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

OpenCode、Cursor 等客户端的写法，以及全局安装后的命令形式，见 [`@wemind/wechat-mcp` 的 README](packages/wechat-mcp/README.md)。需要把数据放到别的目录时，在 `env` 里加 `WECHAT_DATA_DIR`。

## 能做什么

- **MCP 形态**：6 个工具——扫码登录、查扫码状态、登出、长轮询收消息、发文本、打字状态。媒体消息只返回占位符，需要真实媒体请用 daemon。
- **常驻形态**：7×24 收文本 / 图片 / 语音 / 文件 / 视频，发文本 / 图片 / 文件 / 视频（语音只收不发）；出站图片、文件、视频；长回复自动转 `.md`；多账号；远程任务与 worker 进程池；运行时切换大脑。
- **接什么大脑**：内置 10 个 agent 定义——`opencode`、`cline`、`qoder`、`gemini`、`deepseek`（DSH）、`kiro`、`copilot`，以及经适配器接入的 `claude-code`、`codex`、`pi`；`pi` 还需要本机有 `pi` 命令。Copilot 不参与自动探测，要用 `wemind brain set copilot` 显式选；Claude Code / Codex 的配置路径随 `direct` / `managed` 不同，见接入文档。

## 安全提醒

- 常驻 daemon 会让大脑**免确认执行本机工具**。微信平台限制决定了只有**扫码登录这个 bot 的微信号（登录者）**能给它发消息；代码里另有一份按账号的 `allowFrom.json` 白名单，是给**别人**放行用的（登录者始终放行，清空只会更严）。
- `account.json`、`state.json` 等凭证文件在 POSIX 下是 `600`；**Windows 下是明文**，请用文件夹权限或磁盘加密保护 `~/.wemind/`。
- 同一个 bot token 只能有一个 poller；切换形态前先停掉另一个。

## 文档

| 入口                                                           | 内容                                       |
| -------------------------------------------------------------- | ------------------------------------------ |
| [新手教程](docs/使用指南/新手教程.md)                          | 从扫码到开机自启、常见问题                 |
| [命令一览](docs/使用指南/命令一览.md)                          | 全部 `wemind` 子命令与微信指令（自动生成） |
| [daemon README](packages/wechat-daemon/README.md)              | 安装、常用命令、常驻方式、数据与安全       |
| [MCP README](packages/wechat-mcp/README.md)                    | 各客户端配置、6 个工具、限制               |
| [接入其它 ACP Agent](docs/接入方案/接入其它-ACP-Agent.md)      | 每个 agent 的安装、认证、MCP 差异          |
| [数据目录与环境变量](docs/使用指南/速查-数据目录与环境变量.md) | `~/.wemind/` 下每个文件、全部环境变量      |
| [部署与运维](docs/repowiki/10-部署与运维.md)                   | 常驻原理、进程树、故障恢复、排障           |
| [系统架构](docs/repowiki/02-系统架构.md)                       | 三包协作、两种接入形态                     |
| [全库文档索引](docs/README.md)                                 | 按读者与主题分组                           |

给 AI 编码助手：先读 [`AGENTS.md`](AGENTS.md)，再按需查 [`docs/ai/`](docs/ai/README.md)。

## 开发

```bash
git clone https://github.com/imwangpan/WeMind.git
cd WeMind
npm install
npm run build      # 三包类型检查 + 打两个发布包
npm test           # 单元测试
npm run verify     # 提交前统一自检（CI 同口径）
```

仓库是 npm workspaces 三包：`wechat-ilink-core`（iLink 协议内核，私有 JIT 源码包，不单独发布）、`wechat-mcp`、`wechat-daemon`。两个发布包用 tsdown 把 core 内联进单文件产物，并带 `.js.map`；错误堆栈由 `describeError()` 映射回 `src/*.ts`。

## License

MIT
