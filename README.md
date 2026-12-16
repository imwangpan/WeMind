# WeMind

> _Your AI mind, reachable on WeChat. —— 你的 AI 大脑，在微信上随时可达。_

[![npm @wemind/cli](https://img.shields.io/npm/v/%40wemind%2Fcli?label=%40wemind%2Fcli)](https://www.npmjs.com/package/@wemind/cli)
[![npm @wemind/wechat-mcp](https://img.shields.io/npm/v/%40wemind%2Fwechat-mcp?label=%40wemind%2Fwechat-mcp)](https://www.npmjs.com/package/@wemind/wechat-mcp)
[![node](https://img.shields.io/node/v/@wemind/cli)](https://www.npmjs.com/package/@wemind/cli)
[![CI](https://github.com/imwangpan/WeMind/actions/workflows/ci.yml/badge.svg)](https://github.com/imwangpan/WeMind/actions/workflows/ci.yml)

WeMind 把**个人微信**接到你设备上已经装好的 AI agent：你在微信发一句，本机 AI 处理完，结果再发回微信。微信只是入口，AI 在本机跑，收发的文件也存在本机。

它有两种用法，共用一个 iLink 内核（腾讯官方的 iLink / 微信 ClawBot 渠道封装）：

| 用法             | 适合谁                                                    | 装什么                         | 谁在收消息                      |
| ---------------- | --------------------------------------------------------- | ------------------------------ | ------------------------------- |
| MCP 形态         | 已经有 Claude Desktop、Cursor、OpenCode 等 MCP 客户端的人 | `@wemind/wechat-mcp`           | 你的客户端按需拉起 `wemind-mcp` |
| 常驻形态（推荐） | 想让微信一直在线、由本机 AI 自动回复、还能远程派任务的人  | `@wemind/cli`（命令 `wemind`） | 后台常驻的 `wemind` daemon      |

> 同一个机器人账号同一时间只能有一个程序收消息，所以两种用法二选一。

## 快速开始

### A. 接入 MCP 客户端（不推荐）

在 Claude Desktop 的 `claude_desktop_config.json` 或 Cursor 的 `~/.cursor/mcp.json` 里加一段：

```json
{
  "mcpServers": {
    "wechat": { "command": "npx", "args": ["-y", "@wemind/wechat-mcp"] }
  }
}
```

重启客户端，对 AI 说「登录微信」，它会让二维码给你扫。扫完就能在微信里和它聊天。

### B. 想让它常驻（推荐用法）

```bash
npm i -g @wemind/cli
wemind login --label 工作号 --start   # 扫码登录，顺带启动常驻
wemind list                          # 看账号和运行状态
```

然后用微信给这个 bot 发一句「你好」。

> **包名不等于命令名**：装的是 `@wemind/cli`，敲的是 `wemind`。不想安装、临时跑一次，用 `npx -y @wemind/cli`；`npx wemind` 不可用。

更细的步骤（其他客户端的配置、扫码方式、开机自启、装不上怎么办）看 [新手教程](docs/使用指南/01-安装与登录.md)；两条路的完整说明看功能手册 [01 安装与账号](docs/功能手册/01-安装与账号.md) 和 [09 MCP 形态](docs/功能手册/09-MCP-形态.md)。

## 能做什么

| 能力         | 一句话                                                           | 详见                                                                               |
| ------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 收发消息     | 长轮询收、自动去重、只回登录者；进度提示和「正在输入」           | [02](docs/功能手册/02-收消息与发消息.md)                                           |
| 图片与文件   | 收图片、文件、视频、语音；能发图片、文件、视频；敏感文件默认拦截 | [03](docs/功能手册/03-图片、文件与语音.md)                                         |
| 和 AI 对话   | 流式回复、工具进度、连续发送上限、切换大脑                       | [04](docs/功能手册/04-和-AI-对话.md)                                               |
| 会话管理     | 多会话、恢复、重命名、删除、独立工作区、交接摘要                 | [05](docs/功能手册/05-会话工作区与交接.md)                                         |
| 微信指令     | 中文和斜杠两种写法，用来切会话、派任务、换大脑                   | [06](docs/功能手册/06-微信指令.md)                                                 |
| 后台任务     | 把活派给 worker，随时插话、续跑、叫停；重启后接着跑              | [07](docs/功能手册/07-后台任务-派活.md) · [08](docs/功能手册/08-后台任务-跟进.md)  |
| 换大脑       | 内置 10 个 agent 预设，也能接你自己的 ACP agent                  | [11](docs/功能手册/11-AI-大脑与-Agent.md) · [12](docs/功能手册/12-自定义-Agent.md) |
| 本机控制 MCP | 让大脑或别的本机 agent 查任务、派活、续跑、结束                  | [10](docs/功能手册/10-控制-MCP.md)                                                 |
| 多账号与常驻 | 每个微信号一份独立数据；开机自启、日志轮转、后台守护             | [13](docs/功能手册/13-配置数据与安全.md) · [14](docs/功能手册/14-常驻与运维.md)    |

## 三条硬性限制

1. **一个 bot 只能有一个程序收消息**：别同时开 daemon 和 MCP，也别同时开两套常驻。
2. **不能主动发起对话**：只能回复收到的消息，因为发消息依赖对方先发来的会话凭据。
3. **连续发送约 10 条**：进度消息也占额度；到上限会暂停提示、继续在后台处理，完成后把结果发给你。

## 去哪看细节

- **想照着一步步做** → [新手教程](docs/使用指南/01-安装与登录.md)
- **想查某个功能怎么用** → [功能手册](docs/功能手册/README.md)，含 [功能清单](docs/功能手册/功能清单.md) 和 15 章正文
- **想查命令** → [命令参考](docs/使用指南/命令参考.md)（由代码生成）｜ [命令行速查](docs/功能手册/附录/命令行速查.md)
- **想接自己的 agent** → [接入其它 ACP Agent](docs/接入方案/接入其它-ACP-Agent.md) ｜ [接入控制 MCP](docs/接入方案/接入-控制-MCP.md)
- **想改代码** → [开发者入口](docs/ai/README.md)（架构、已知坑、硬约束）｜ [repowiki](docs/repowiki/README.md)
- **遇到问题** → [常见问题](docs/功能手册/15-常见问题.md) ｜ [排障速查](docs/repowiki/10-部署与运维.md)

## 开发

```bash
git clone https://github.com/imwangpan/WeMind.git
cd WeMind
npm install
npm run build        # 三包类型检查并打包两个发布包（运行中更新请用 wemind rebuild，勿直接覆盖 dist）
npm test             # 单元测试
npm run verify       # 提交前自检：打包、lint、格式、测试、文档守卫
npx tsx packages/wechat-daemon/src/cli.ts <命令>   # 从源码跑 CLI
```

仓库是 npm workspaces：`packages/wechat-mcp`（MCP server）、`packages/wechat-daemon`（常驻 daemon 与 `wemind` 命令）、`packages/wechat-ilink-core`（iLink 内核，源码直接内联，不发布）、`apps/website`（官网）。需要 Node ≥ 24.11。

## 安全与渠道限制

- **凭证**保存在 `~/.wemind/<账号>/`。POSIX 系统会设成 600；**Windows 上 chmod 无效，文件是明文**，请用目录权限或磁盘加密保护。
- **登录者白名单**（`allowFrom.json`）默认拒绝，登录时自动写入登录者。别清空它；清空后除登录者外的发件人全被拒。
- **权限默认放行**：WeMind 自动应答 agent 的权限请求（设 `WEMIND_ACP_AUTO_ALLOW=0` 关闭）；各 agent 预设本身也常带自己的免审批开关。消息一旦被接受，就能让 AI 在本机执行工具。
- **渠道**是腾讯官方 iLink / 微信 ClawBot（`ilinkai.weixin.qq.com`），面向个人微信，不是企业微信。官方保留随时停服的权利，别拿它跑关键业务。
- **隐私**：消息会经过腾讯渠道和本地 agent，对话内容有外发，请自行评估。

## 致谢

- 项目灵感来源于 [Howardzhangdqs/mcp-wechat-server](https://github.com/Howardzhangdqs/mcp-wechat-server)（MIT）。
- iLink 协议细节、session-guard 与上下线通知实现借鉴自微信官方插件 [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)（MIT）。

## 许可证

[MIT](LICENSE)。

---

> **最后核对**：2026-12-02 ｜ 本文描述当前分支的最新代码；已发布版本见 [CHANGELOG](docs/发布与变更记录/CHANGELOG.md) 与 npm。
