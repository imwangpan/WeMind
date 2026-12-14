# 05 · 换大脑与接入新 Agent

> 「大脑」就是真正干活的那个 AI。这里讲怎么换、怎么加新的。
>
> **做完你会得到**：知道当前用的是谁、怎么换成另一个、怎么把没内置的 agent 接进来。
>
> **最后核对**：2026-12-03

---

## 大脑是什么

WeMind 自己不产生智能。它把微信消息交给本机一个实现 **ACP 协议**的 AI agent，再把回复发回微信。这个 agent 就是「大脑」。

两条路线里，大脑的来源不同：

- 路线一（MCP）：用你客户端自带的 AI，没有「换大脑」这回事。
- 路线二（常驻）：WeMind 调本机的 agent。可以换，也可以给任务单独指定。

## 看当前用的是谁

微信发：

```text
AI
```

会回当前对话大脑、默认任务大脑、池里在跑的 worker，以及所有可选 agent（✅ 可用 / ❌ 不可用）。

终端：

```bash
wemind brain 我的号              # 解析结果：用的是谁、从哪来的
wemind agent list                # 所有 agent 定义与可用性
wemind agent show codex --explain # 最终生效值，以及内置/brain.json/环境变量各层来源
```

## 不指定时怎么选

按这个顺序找第一个能用的：

```text
opencode → cline → qoder → gemini → deepseek → kiro
```

Claude Code、Codex、pi、Copilot 这类要另装适配器的，**不参与自动探测**，得显式选。

来源优先级：`WEMIND_BRAIN` 环境变量 > 账号目录下的 `brain.json` > 自动探测。

## 换对话大脑

微信发：

```text
切换大脑 codex
```

终端：

```bash
wemind brain switch codex
```

**当场生效，不用重启。** 它会先把当前这条回复说完，再启动新大脑；成功了才记住，起不来会自动退回原来那个并告诉你一声。

## 换「跑任务」的大脑

对话用 A，任务用 B，可以分开。

微信：

```text
切换任务大脑 kiro
```

终端：

```bash
wemind brain switch kiro --worker
```

这个切换**只存在进程里，不写配置文件**，daemon 重启后回到 `brain.json` 里的值。答复里会说明这一点。

## 把某个 agent 设为默认

想让某个号以后一直用 codex：

```bash
wemind brain set codex 我的号
```

这条会写进 `brain.json`。想改启动方式：

```bash
wemind brain set codex --extra-args "--某个开关"   # 追加在预设参数之后
wemind brain set codex --model gpt-5              # 指定模型
wemind brain set codex --bin /自定义路径           # 换可执行文件
```

`--args` 是**整段替换**预设参数，容易把 `acp` 这类模式参数弄丢，慎用；要加东西用 `--extra-args`。

改完想立刻生效，加 `--restart`，或手动 `wemind restart 我的号`。

## 换大脑后上下文怎么办

新大脑不知道你们之前聊了什么。两个办法：

1. 微信发 `交接`，让它把当前上下文写成摘要；切过去之后，你发的**第一条**消息会自动带上这份摘要（只带一次）。
2. 不管它，新大脑从零开始，但旧会话还在，发 `会话列表` / `恢复会话` 能切回去。

## 接入一个没内置的 agent

不用等 WeMind 发版。前提是它能以 ACP 模式启动，并且支持 `initialize`、`session/new`、`session/prompt` 三件事。

**第 0 步：看本机指南**

```bash
wemind agent guide
wemind agent guide --message   # 直接给出一段可以粘贴给 Agent 的话
```

指南里的命令按你**实际的调用方式**回显（源码运行会写成 `node …/cli.js`）；不想手做的话，把 `--message` 那段发给任意能执行命令的 Agent。

**第 1 步：探测**

```bash
wemind agent probe <可执行文件> --args "…" --draft
```

它会启动进程、握手、问能力，然后输出一份定义草稿。默认**不发真实 prompt**（不花钱）；加 `--deep` 才会真发一条。

**第 2 步：补草稿**

草稿里探不出来的字段要你手填，比如 `realHome`（真实配置目录）、`mcpDelivery`、`sessionMode`。字段说明看：

```bash
wemind agent spec
```

**第 3 步：只校验数据**

```bash
wemind agent check 我的agent.json --schema
```

不启动进程，只查字段。

**第 4 步：真握手**

```bash
wemind agent check 我的agent.json
```

这次会真起进程，确认能连上。

**第 5 步：装上**

```bash
wemind agent add 我的agent.json
```

也可以手工放到 `<根>/.agents/<name>.json`，文件名必须和 `name` 完全一致。

**第 6 步：一条命令验到底**

```bash
wemind agent verify 我的agent          # 定义 → 握手 → 真实任务 → 日志四行；不会切换大脑
wemind brain switch 我的agent
```

`verify` 会真的派一个「只回复 OK」的任务，并在 `daemon.log` 里核对 `spawn → initialized → session/new ok → prompt ok` 四行。`brain switch` 只代表握手成功，不代表第一句真话能过——所以先 verify 再切。

## 接入时的几个硬规则

- **同名会整条替换内置定义**，没写的字段不会继承。写坏了会明确报错，并遮住同名内置，不会静默回退。
- **定义里不能写密钥**。密钥由 daemon 的进程环境提供。
- **`direct` 模式下 WeMind 不写 agent 的真实配置**；只有你显式执行 `wemind config agent …` 才会写，并自动备份。
- **`managed` 模式**才会按账号生成隔离副本（`brain-home` / `worker-home`）。

## 换大脑出问题

| 现象                     | 先看                                                        |
| ------------------------ | ----------------------------------------------------------- |
| `❌ 不能用「X」执行任务` | 这个 agent 定义坏了或没装；`wemind agent list` 看 ❌ 的原因 |
| 切过去没反应             | `wemind log --errors`；`wemind brain check` 真起一次握手    |
| 切完又退回去了           | 新大脑启动失败，日志里有原因；旧的那个还在                  |
| 任务用的还是旧大脑       | 「切换任务大脑」只管之后的**新任务**，在跑的不换            |

更多见[08 · 排障与升级](08-排障与升级.md)。

## 下一步

- 每个内置 agent 的能力差异：[功能手册 11 章](../功能手册/11-AI-大脑与-Agent.md)
- 定义字段逐个解释：[功能手册 12 章](../功能手册/12-自定义-Agent.md)
- 各 agent 的安装与登录：[接入方案](../接入方案/接入其它-ACP-Agent.md)
