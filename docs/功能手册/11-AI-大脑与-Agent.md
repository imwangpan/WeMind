# 11 AI 大脑与 Agent

> 最后核对：2026-12-30

**一句话**：WeMind 自己不造 AI；它把本机装好的 AI Agent 接过来，当“大脑”用。

这一章讲：能接哪些、怎么决定用哪个、接上之后有什么差别。想接入一个不在内置列表里的 Agent，看 [12 自定义 Agent](12-自定义-Agent.md)。

## 11.1 “大脑”是什么

**一句话**：大脑 = 你电脑上那个真正在思考的程序；WeMind 只负责把微信消息转给它、把它的回答转回微信。

```
微信 → WeMind（收消息、拼上下文）→ 大脑（本机的 AI Agent）→ WeMind → 微信
```

**边界**：

- WeMind 没有内置模型，也不代你付 API 费用；费用算在你自己那个 Agent 的账号上。
- 大脑没装好、没登录时，微信里收不到回复，`wemind log` 里会有对应报错。
- 同一个 daemon 只有一个“对话大脑”；任务可以另用别的 Agent（见 11.4）。

**依据**：`packages/wechat-daemon/src/acp/brain-acp.ts`、`docs/ai/README.md`。

## 11.2 接上的条件：对方会说 ACP

**一句话**：只要一个 AI 工具能当命令行程序启动、又会说 ACP 这套话，就能接。

**三个条件**：

1. 能在终端里跑起来，是个可执行程序。
2. 会说 **ACP**（Agent Client Protocol）：一套“客户端和 Agent 怎么对话”的约定，用标准输入输出传 JSON 消息。
3. 至少有这三样能力：握手（`initialize`）、开会话（`session/new`）、流式回答（`session/prompt`）。

**边界**：

- 只有 HTTP 接口、没有命令行入口的（比如直接调 OpenAI/Anthropic API），目前接不了。
- 有命令行但不会说 ACP 的，需要一个“翻译器”（ACP 适配器），比如 Claude Code 要靠 `claude-agent-acp`，Codex 要靠 `codex-acp`。

**依据**：`docs/接入方案/接入其它-ACP-Agent.md` §0–§1、`packages/wechat-daemon/src/acp/brain-acp.ts`。

## 11.3 内置了哪 10 个

| 名字（填指令用） | 实际启动的程序     | 备注                                     |
| ---------------- | ------------------ | ---------------------------------------- |
| `claude-code`    | `claude-agent-acp` | 需要先全局装适配器，并完成 `claude` 登录 |
| `cline`          | `cline`            | 需要 `npm i -g cline` 并 `cline auth`    |
| `codex`          | `codex-acp`        | Codex 的 ACP 适配器                      |
| `copilot`        | `copilot`          | Copilot CLI                              |
| `deepseek`       | `dsh`              | 桌面端通常自带 `dsh.cmd`                 |
| `gemini`         | `gemini`           | Gemini CLI                               |
| `kiro`           | `kiro-cli`         | 需要 `kiro-cli` 登录                     |
| `opencode`       | `opencode`         |                                          |
| `pi`             | `pi-acp`           |                                          |
| `qoder`          | `qodercli`         | 需要先 `qoder login`                     |

还有一个特殊值 `auto`：让 WeMind 自动挑一个能用的 Agent。

**怎么用**：这些名字直接填在 `切换大脑 <名字>`、`任务 <名字>：正文`、`wemind brain set <名字>` 里。

**边界**：

- 名字必须完全一致（`claude` 不等于 `claude-code`）。
- 每个 Agent 怎么装、怎么登录，各有一份专门文档：`docs/接入方案/接入-<名字>.md`。这里不重复抄，避免两处说法打架。
- `auto` 的挑选顺序是固定的：opencode → cline → qoder → gemini → deepseek → kiro。Copilot 不在自动序列里（它需要额外配置，自动选中容易让人莫名其妙）。

**依据**：`packages/wechat-daemon/src/agents/definitions/*.json`、`packages/wechat-daemon/src/agents/agent-registry.ts:AUTO_PROBE_ORDER`。

## 11.4 谁来决定用哪个

**一句话**：临时环境变量最先，其次账号配置 `brain.json`，都没有才自动探测。

| 优先级 | 来源                    | 怎么设                    | 影响范围                     |
| ------ | ----------------------- | ------------------------- | ---------------------------- |
| 1      | 环境变量 `WEMIND_BRAIN` | 启动 daemon 前设          | 那个进程                     |
| 2      | 账号里的 `brain.json`   | `wemind brain set <名字>` | 那个账号，重启后仍在         |
| 3      | 自动探测                | 不设                      | 按 `auto` 顺序挑第一个能用的 |

**你会看到**（`wemind brain` 或 `wemind brain show`）：

```
配置：kiro（账号 brain.json）
生效：kiro
状态：✅ 可用
```

**怎么用**：

```
wemind brain                  # 看现在配的是谁、能不能用
wemind brain set kiro         # 写进账号配置
wemind brain set auto         # 回到自动探测
wemind brain unset            # 清掉账号配置
wemind brain check            # 真握手检查一次
```

**边界**：

- `wemind list` 在 daemon 运行时显示的是**实际在跑**的大脑（`brain-runtime.json`），可能和 `brain.json` 不一样（比如用环境变量压过、或刚热切换过）；两者不一致时会把两个都写出来。
- `WEMIND_BRAIN` 会压过每个账号的 `brain.json`；同一个终端起的多个账号会一起被改。
- 任务的大脑单独算：`WEMIND_WORKER_BRAIN` 或账号里配的任务大脑（见 11.5），没配就跟随对话大脑。

**依据**：`packages/wechat-daemon/src/cli/subcommands/cli-brain.ts:agentLabel`、`packages/wechat-daemon/src/agents/brain-agents.ts:resolveAgent`、`packages/wechat-daemon/src/agents/brain-config.ts`。

## 11.5 换大脑：四种入口

| 场景                        | 用什么                                               |
| --------------------------- | ---------------------------------------------------- |
| 在微信里换                  | `切换大脑 <名字>`                                    |
| 只换任务的 Agent            | `切换任务大脑 <名字>`                                |
| 在自己终端里换，daemon 在跑 | `wemind brain switch <名字>`                         |
| 换程序路径/参数/模型        | `wemind brain set <名字> --bin … --args … --model …` |

**你会看到**：

- 微信里：`⏳ 正在切到「kiro」…（正在启动新大脑，成功或失败稍后补发消息；这期间发来的消息会等新大脑就绪）`
- 成功后会补一条结果；失败是 `❌ …`，并且**不会写盘**，下次启动还是原来那个。
- 命令行里：`brain switch` 只接受 agent 名，不能带 `--bin/--args`；要自定义二进制用 `brain set`（只写盘），再 `brain switch` 应用。

**边界**：

- `brain switch` 走控制桥，只能传一个 agent 名（安全边界，不接受任意命令）。
- 带 `--bin/--args/--extra-args/--model` 的 `brain set` **不会当场生效**，只写盘；加 `--restart` 或之后 `brain switch` 才应用。
- 热切换失败时不改 `brain.json`：代价是“失败就退回原来那个”，好处是不会留下一个起不来的配置。
- 正在生成回复时会等这一轮跑完（上限 `WEMIND_SWITCH_DRAIN_MS`，默认 30 秒）。
- 换之前想保留上下文，先发 `交接`（见 [05](05-会话工作区与交接.md)）。

**依据**：`packages/wechat-daemon/src/acp/brain-switch.ts`、`packages/wechat-daemon/src/cli/subcommands/cli-brain.ts:105-210`、`packages/wechat-daemon/src/daemon/daemon-control.ts`。

## 11.6 `direct` 和 `managed`：用你的配置，还是给一份副本

**一句话**：默认直接用你本机的真实配置；只有需要“按账号隔离”时才复制一份。

| 模式             | 配置从哪来                                     | 适合谁                                     |
| ---------------- | ---------------------------------------------- | ------------------------------------------ |
| `direct`（默认） | 你本机那份，WeMind 不写、不改                  | 一个人一台机器，想让微信里和终端里完全一样 |
| `managed`        | 每个账号一份副本（`brain-home`/`worker-home`） | 多个微信号、或多套配置要隔离               |

**你会看到**：`wemind agent show` 里的 `home_env`；`direct` 下通常是 `(无)`。

**边界**：

- `direct` 下 WeMind **不会**在启动/运行期改 Agent 的真实配置文件。
- 只有你显式执行 `wemind config agent set|unset|edit` 才会写，`set`/`unset` 会先备份。
- `managed` 才会生成账号专属副本，并把登录态、技能、记忆按规则同步进去。
- 会话隔离：`direct` 下 Agent 自己的会话库是整机共享的，WeMind 只存“这条会话用哪个 id”。

**依据**：`packages/wechat-daemon/src/agents/agent-paths.ts`、`packages/wechat-daemon/src/agents/config/`。

## 11.7 接上之后，差别在哪

**一句话**：ACP 只统一了“怎么说话”，没统一“会不会收图、能不能恢复会话、MCP 怎么装”。

| 差异         | 表现                                                | WeMind 怎么处理                                      |
| ------------ | --------------------------------------------------- | ---------------------------------------------------- |
| 收不收图     | 有的 Agent 收了图也看不见（只保留文字提示）         | 定义里写 `images: false`，提前友好拒绝，不让模型瞎猜 |
| 怎么恢复会话 | 多数用 `session/load`，DeepSeek 用 `session/resume` | 定义里写 `restore`，两种都支持                       |
| MCP 怎么装   | 有的能随会话下发，有的只能写配置文件                | 定义里写 `mcpDelivery`（`acp` 或 `config`）          |
| 要不要免审批 | 有的默认每次工具都问，有的自带 yolo 参数            | 用启动参数或会话模式（`sessionMode`）解决            |

**边界**：

- 这些能力**不靠运行时猜**：WeMind 不解析握手回包里的能力声明（实测不可靠），只认定义文件里写的。
- 所以“换了个新版本、突然支持收图了”不会自动生效，要改定义。
- 反向请求（Agent 反过来问客户端“这个工具能跑吗”）统一由 WeMind 自动放行；关掉自动放行用 `WEMIND_ACP_AUTO_ALLOW=0`。

**依据**：`packages/wechat-daemon/src/agents/agent-definition.ts:AgentRestoreMode`、`:AgentMcpDelivery`、`packages/wechat-daemon/src/acp/protocol/acp-reverse.ts`。

## 11.8 MCP 是怎么送进大脑的

**一句话**：两种送法，随会话下发（`acp`），或写进 Agent 自己的配置文件（`config`）。

| 送法     | 怎么工作                                     | 典型 Agent                                        |
| -------- | -------------------------------------------- | ------------------------------------------------- |
| `acp`    | 开会话时把 MCP 列表放在 `session/new` 参数里 | claude-code、codex、deepseek                      |
| `config` | 把 MCP 写进 Agent 的配置文件                 | cline、copilot、gemini、kiro、opencode、pi、qoder |

**边界**：

- `config` 模式在 `direct` 下**不会**偷偷改你的真实配置：只告警；要装控制 MCP 得显式 `wemind control-mcp install --agent <名字>`。所有客户端共用固定 hub HTTP 配置（`http://127.0.0.1:8777/mcp`，带持久 token）；配置型 direct brain/worker 调账号相关工具时按首轮提示带 `role` 和固定 `account`（详见 [10 控制 MCP](10-控制-MCP.md)）。
- `managed` 下写的是账号副本，不碰真实配置；控制 MCP 自动写成固定 stdio proxy 条目。
- 托管的 MCP 集永远排除微信 MCP，避免两个程序抢消息；Agent 原生配置里有微信 MCP 只会告警。
- 改完 MCP 需要重启大脑；微信里 `加载`/`卸载` 会自动处理，命令行里要 `wemind config reload`。

**依据**：`packages/wechat-daemon/src/agents/definitions/*.json` 的 `mcpDelivery`、`packages/wechat-daemon/src/agents/managed/mcp-adapters.ts`。

## 11.9 大脑相关的常见故障

| 现象                       | 多半是什么                       | 怎么办                                       |
| -------------------------- | -------------------------------- | -------------------------------------------- |
| 切换大脑后立刻退回原来那个 | 新 Agent 启动失败                | 看 `wemind log`；失败不会写 `brain.json`     |
| 回复“认证失败/请登录”      | Agent 自己的登录态过期           | 在终端里跑一次那个 Agent，按它自己的方式登录 |
| 任务能派出去但马上中断     | 该 Agent 起不来或账号/模型有问题 | 看中断提示；修好后 `#编号 继续`              |
| 切换后“失忆”               | 没做交接，或新 Agent 不支持恢复  | 先 `交接`；恢复失败会明确报错                |
| 定义文件改了没反应         | daemon 还在用旧配置              | `wemind config reload` 或重启                |

**依据**：`packages/wechat-daemon/src/acp/brain-switch.ts`、`packages/wechat-daemon/src/daemon/daemon-control.ts` 的 `config.reload` 分支。

## 相关文档

- [接入其它 ACP Agent](../接入方案/接入其它-ACP-Agent.md)：单个 Agent 的启动参数与实测状态。
- [AI 上下文 README](../ai/README.md)：内置 Agent 表与默认参数。
- `docs/接入方案/` 下的 `接入-*.md`：每个内置 Agent 一篇。
