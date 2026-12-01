# 配方：端到端验收

> **最后核对**：2026-11-14
>
> 目标：用最短路径证明「微信 → daemon → ACP 大脑 → 微信」真的通，而不是只看编译通过。
> 前置：已构建、已登录一个 bot、`allowFrom` 包含你的微信（登录时自动写入，通常无需手动加）、至少一个 ACP agent 可用。

---

## 0. 分层验收（从便宜到贵）

| 层                 | 命令                                                                          | 证明什么                                          |
| ------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------- |
| L1 编译/单测       | `npm run build && npm run typecheck && npm test`                              | 代码不崩                                          |
| L2 大脑可用        | `node .../cli.js brain check <key>`                                           | 二进制存在 + 能实现 ACP（initialize/session-new） |
| L3 ACP 冒烟        | `wemind agent probe <bin> ... --deep`（旧 `node scripts/acp-probe.mjs` 兼容） | prompt / update / load\|resume / 反向请求         |
| L4 微信单轮        | 发一条消息，看 `prompt ok` + 收到回复                                         | iLink + daemon + brain 全链路                     |
| L5 多轮/自愈       | 杀 daemon → 再起 → 追问上一轮                                                 | session 恢复                                      |
| L6 任务/图片/MCP   | 按需                                                                          | 专项能力                                          |
| L7 控制面（1.2.0） | §7.1 的九项（切脑 / 回滚 / 多任务 / 会话 / 交接 / CLI 桥）                    | 热切换、会话管理、CLI 免重启                      |

> 没有 L4 的证据，不要写「已端到端验证」。
> L7 会**改账号状态**（切大脑 / 删会话 / 派任务），跑之前想清楚你是在哪个账号上跑。

> **探针临时目录（2026-11-17）**：`wemind agent probe` 每次自建 `wemind-agent-probe-*` 临时根，默认 cwd 是其中的 `cwd/`；显式 `--home` / `ACP_HOME` 如果位于系统临时目录，也会在结束时删除（`--keep` / `ACP_KEEP=1` 才保留）。因此 `drift-check.txt` 写在本次探针的临时 cwd 里，**默认随目录删除**；不要再按旧路径 `%TEMP%\wemind-acp-probe` 去找，需要检查产物时加 `--keep` 并从输出的 `cwd` 字段取路径。

DSH 的 L3 示例（隔离凭据；不要把真实 `~/.dsh` 交给探针）：

```powershell
$env:ACP_BIN = "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd"  # 按实际安装位置调整
$env:ACP_ARGS = '["--profile","acp"]'
$env:ACP_SHELL = "1"
$env:ACP_HOME_ENV = "DSH_HOME"
$env:ACP_HOME = "$env:TEMP\dsh-probe"
$env:ACP_MODEL = '["<provider>","<model>"]'   # 可选覆盖（rc.3 已无 deepseek-account；探针会显式 set_config_option）；想复现「跟随日常 dsh」，把你**真实**的 `~/.dsh/profiles/acp/cordis.patch.yml` 复制进 ACP_HOME、并去掉 ACP_MODEL——那份里要有 `- id: acp` / `agent-default-model` / `web-search-deepseek`（缺 `- id: acp` 时 `wemind brain` 会给片段），否则 dsh 仍会退回 deepseek-official（需要该路由的凭据）
# 可选：把 ~/.dsh/.credentials.yaml 复制到 ACP_HOME（敏感文件，测完删除）
node scripts/acp-probe.mjs
```

> **2026-11-03 两个回归点**（改 kiro/DSH 相关代码后重跑）：
>
> - **kiro v3**：临时 `KIRO_HOME` 的 `settings/cli.json` 写 `{"acp.agentEngine":"v3"}`，`wemind brain check` 应通过；看 `managed` 模式的 `brain-home/settings/permissions.yaml`（`direct` 直接用真实 `~/.kiro`）是 allow-all，且解析出的 args 已没有 `--trust-all-tools`（多了 `--agent-engine v3`）。真实设置已有 `permissions.yaml` 时不得被覆盖。
> - **DSH 会话隔离（仅 `managed` 模式）**：看 `<账号目录>/agent-sessions/deepseek/session-root-{brain,worker}.patch.yml` 与两个 root 目录；要复现旧故障，先在 `brain-home/sessions/` 放一个平铺会话文件再跑 `wemind brain check`（修复后 DSH 不再读那个目录）。`direct` 不追加 `--patch`，用 DSH 真实会话库。模型过期用 `wemind brain` 看是否给出 `no configured model` 的替换提示。

Claude Code 的 L3 示例（需要先 `npm i -g @agentclientprotocol/claude-agent-acp`，Node ≥22；用临时 `CLAUDE_CONFIG_DIR`，别碰真实 `~/.claude`）：

```powershell
$env:CLAUDE_CONFIG_DIR = "$env:TEMP\claude-acp-probe"
$env:ACP_BIN = "claude-agent-acp"
$env:ACP_ARGS = "[]"
$env:ACP_SHELL = "1"
$env:ACP_HOME_ENV = "CLAUDE_CONFIG_DIR"
$env:ACP_HOME = "$env:TEMP\claude-acp-probe"
$env:ACP_PROMPT = "Remember the secret word: PINEAPPLE. Reply with exactly: STORED"
$env:ACP_SECOND = "What was the secret word? Reply with just the word."
$env:ACP_HARD_KILL = "1"
node scripts/acp-probe.mjs
```

> 没有登录态时先 `claude` 登录，或在当前进程设 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`（自定义网关再加 `ANTHROPIC_BASE_URL`）。适配器报 `Claude native binary not found` 时，重装不要 `--omit=optional`，或设 `CLAUDE_CODE_EXECUTABLE` 指向本机 `claude`。

pi 的 L3 示例（先 `npm i -g @earendil-works/pi-coding-agent` + 终端 `pi` 登录 + `npm i -g pi-acp`；`ACP_TEST_TOOL=1` 连「默认不逐次审批」一起验）：

```powershell
$env:PI_CODING_AGENT_DIR = "$env:TEMP\pi-acp-probe"
$env:ACP_BIN = "pi-acp"
$env:ACP_ARGS = "[]"
$env:ACP_SHELL = "1"
$env:ACP_HOME_ENV = "PI_CODING_AGENT_DIR"
$env:ACP_HOME = "$env:TEMP\pi-acp-probe"
$env:ACP_TEST_IMAGE = "1"
$env:ACP_TEST_TOOL = "1"      # 写 drift-check.txt；断言 0 个 request_permission + 文件真的落盘
$env:ACP_HARD_KILL = "1"
node scripts/acp-probe.mjs
```

> 启动前把真实 `~/.pi/agent/settings.json` / `auth.json` / `models*.json` 复制进探针 home（`settings.json` 里有默认 provider/model，缺了 `session/new` 的 `model` 可能为空）。pi-acp 还会从真实 `homedir()` 读 `~/.pi/pi-acp/session-map.json`、`~/.pi/agent/prompts`、`~/.agents/skills`——探针隔离不了这部分。

---

## 1. 准备

```powershell
# 1) 构建
npm run build
npm run typecheck
npm test

# 2) 环境事实
pwsh -NoProfile -File scripts/doctor.ps1

# 3) 账号
wemind list
```

> **在 VS Code 集成终端里跑 `npm test`**：VS Code 的「智能自动附加」会给 node 注入调试 bootloader（`NODE_OPTIONS=--require …/ms-vscode.js-debug/bootloader.js` + `VSCODE_INSPECTOR_OPTIONS`），测试里起的真实子进程会偶发卡住/超时——用 `NODE_OPTIONS= npm test`（PowerShell：`$env:NODE_OPTIONS=$null` 后再跑）。1.2.0 起 daemon 自己的脱离式 spawn 已过 `debug-env.ts` 净化，1.4.0 起 `spawn-agent.ts` 给 ACP 子进程的环境也摘掉这段引导（修复 `cbf9e26` 未进 1.3.0），都不受影响；受影响的是测试进程本身。

> 下文的 `wemind` 指已发布的 CLI（`npm i -g @wemind/cli`，安装后用 `wemind version` 验证）。
> 在仓库里跑源码版时等价于 `node packages/wechat-daemon/dist/cli.js <子命令>`；两种方式操作同一份 `~/.wemind/` 数据。

如果还没有账号：

```powershell
wemind login --label 我的bot --start
```

> 登录会出二维码，需要你本人扫码；这一步无法由 CI 代跑。

---

## 2. 选大脑 & 自检

```powershell
wemind brain <key>
wemind brain check <key>
```

期望：`可用：✅ ...`，且 `brain check` 打印 `ACP 握手成功（initialize + session/new）`。

如果失败：先看 [`debug-daemon.md`](debug-daemon.md) §3.1，不要直接改代码。

---

## 3. 启动

```powershell
wemind start <key>
wemind list
```

期望：`运行中(pid ...) brain(pid ...)`（brain 是懒启动，第一条消息后才有 pid）。

---

## 4. 微信单轮（L4）

1. 用**登录者本人**的微信给 bot 发：`你好，只回复 OK`；
2. 看日志：

```powershell
Get-Content "$env:USERPROFILE\.wemind\<key>\daemon.log" -Tail 80
```

期望顺序：

```text
[wemind/wechat-daemon] turn start to=...
[wemind/wechat-daemon/acp] spawn ...
[wemind/wechat-daemon/acp] initialized
[wemind/wechat-daemon/acp] session/new ok ...   # 首次
[wemind/wechat-daemon/acp] → session/prompt#...
[wemind/wechat-daemon/acp] prompt ok ... chunks=N updateTypes=[...]
[wemind/wechat-daemon] replied to ...
```

3. 微信收到回复。

---

## 5. 多轮 / 自愈（L5）

1. 发「记住暗号 PINEAPPLE，只回复收到」；
2. 杀掉 daemon（`wemind stop <key>`），再 `start`；
3. 发「暗号是什么？只回复暗号」；
4. 期望：回复包含 `PINEAPPLE`，日志出现 `session/load ok` 或 `session/resume ok`。

> 如果出现 `session/load failed ... creating new`，且 agent 支持 resume，说明 M2 的 resume 兜底还没做；记录为缺陷，不要当成「模型记性差」。

---

## 6. 任务 / 图片 / MCP（L6）

### worker（1.2.0：多任务 + 进程池）

CLI：

```powershell
wemind task "在任务目录创建一个 hello.txt，内容为 hello"
wemind task "统计一下仓库里 TODO 的数量" --agent opencode    # 指定 agent（只影响这一条，不改默认任务大脑）
wemind task-list                                           # 编号/agent/状态/轮次/时长
wemind task-reply 2 "继续"                                  # 发给指定编号
wemind task-stop 2                                         # 单条；task-stop 全部 = 全停
```

微信端等价：`任务：xxx`、`任务 opencode：xxx`、`任务列表`、`#2 继续`、`结束任务 2`。

**CLI 侧的表格与「全部继续」（2026-11-19）**：`wemind task-list` 打印的是**终端里真正对齐的表格**——终端不渲染 markdown，所以由 `renderTaskTable()` 按显示宽度算好列宽（中文/emoji 算 2 列），用 `│` 分隔、`─`/`┼` 画表头线，行如 ` #5  │ 待继续 │ 🤖【任务】… │ opencode │ 3 │ 5h52m`。核对点：每一行的 `│` 必须在同一列（宽度算错就会错位）；状态列只有中文没有图标（`▶️`/`⏸️` 在部分终端宽度不固定）；最近输出按宽度截断，末尾带 `…`。`wemind task-resume-all`（或 `wemind task-resume-all <账号>`）应回 `▶️ 已让 N 条任务继续运行：#1、#2` —— 与微信 `全部继续` **同一实现**，日志 `task: resume-all(local) -> …`；没有「待继续」时回 `没有「待继续」的任务。正在运行和等你回复的任务都不受影响。`。daemon 没跑时会提示先 `wemind start`（状态在 daemon 进程里，CLI 自己改不了）。

**任务列表排版（2026-11-17 定型）**：发 `任务列表` 应收到 markdown 表格（微信能渲染），列序是 `#编号` / 状态（图标在状态格子里）/ 最近输出 / agent / 轮次 / 时长，行如 `| #5 | ⏸️ 待继续 | 最近输出… | opencode | 3 | 5h52m |`（最近输出压成单行、≤80 字，没有的显示 `—`）。表格里**不应出现**裸 `|`（会被 `cell()` 换成 `∣`）或反引号（会吞整行）。日志 `task: list(<user>): 📋 任务（N 条…）`。**表下的状态说明只能指向「本表末列」或「`#N 继续`」，不能写「先用 `#N` 看它最近在做什么」**——裸 `#N` 的语义是设收件人，不是查询（2026-11-17 指出并修）。

**全部继续 / 全部结束（2026-11-17 新增）**：先造两条「待继续」（重启 daemon 让在跑/等回复的任务转态，或手工把 `tasks.json` 的 `status` 改成 `interrupted`）→ 微信发 `全部继续` → 回执 `▶️ 已让 2 条任务继续运行：#1、#2` 并附「（这几条同时运行，互不等待。看进展发「任务列表」；要给某条补一句话用「#编号 正文」，停某条用「结束任务 <编号>」，全停发「全部结束」。）」；日志 `task: resume-all -> …`，`tasks.json` 里两条都应回到 `running`，且各自 `session/load`（不是 `session/new`）。`/resume all` 等价。没有「待继续」时回 `没有「待继续」的任务。正在运行和等你回复的任务都不受影响。`（2026-11-18 措辞：不再说「停在半路」「拉起」）。再发 `全部结束`（或 `结束所有任务`）→ 回执 `🛑 已结束全部任务（N 条），当前没有正在运行的任务。`，**并且连「待继续」的记录一起清掉**（`🧹 另清掉 M 条待继续的记录（#1、#2）。`）；只剩待继续记录时回 `🧹 已清掉 M 条待继续的任务记录（…）。`；控制 MCP 的 `wemind_task_stop` 通过 `stopTask` 的 `onOutcome` 判断成功；`🛑`/`🧹` 只用于用户可见回执，没有可结束任务时不算成功；真的什么都没有时回 `没有要结束的任务：当前没有正在运行的任务，也没有待继续的。`（2026-11-17）。顺带核对：`任务列表` 是 markdown 表格（`| #5 | ⏸️ 待继续 | … | opencode | 3 | 5h28m |`），表头 `| 任务 | 状态 | 最近输出 | Agent | 轮次 | 时长 |`；日志有 `task: list(<user>): 📋 任务（N 条）`。

期望：`task-list` 有输出、状态从「跑」到「完成」；任务目录出现文件；结束一条「等你回复」的任务后进程**留着复用**（`wemind list` 仍能看到空闲 worker），空闲 5 分钟后被回收（结束「正在跑」的那条只能力杀，进程不保留）。

**provider 报错不抢消息（2026-10-29 新增，真机最省事的做法是拿一条余额不足的 agent 现成复现）**：派一条注定失败的任务（如当前 `deepseek` 余额不足）→ 推送应是「中断了（**额度/余额不足**）」、`任务列表` 显示「**待继续**」而不是「等你回复」→ **紧接着发一条无编号的普通消息**（如「在吗」）→ 它必须**走大脑**（修复前：被那条 waiting 任务吞掉，又白失败一轮）；**账号修好后**再回「继续」/`#n 继续` 才是能续上的那一步（账号没修好时续跑只是又失败一轮、退回「待继续」，这是预期的）。日志对照 `task <n> turn failed:` 紧跟着的 `task <n> provider issue（…）→ 已转「待继续」`。

**waiting 不再接管无编号消息（2026-11-02 新增）**：派一条会停下等回复的任务（让它问一个问题）→ 结果推送末尾应有 `↩ 回这条任务用「#2 正文」；不带前缀的消息默认交给大脑。` → 紧接着发一条普通消息（如「在吗」）→ 必须走大脑（日志是 `turn start`，不是任务注入）→ 再发 `#2 正文` → 这次才进任务。旧版的行为是「只要有一条 waiting，任何无前缀消息都喂给它」——这条用例就是回归护栏。

**`任务：` 一律新建（2026-11-17 新增，改掉「有活跃任务就追加」）**：任务 #1 在跑（或停在 waiting）时再发 `任务：…` → 必须是 `task: dispatch:` + 新编号（**不能**是 `task: inject` 或 `📝 已记下给 #N 的补充`），回执里另带一句 `（#1 还在跑，两条并行；要接着它说就发「#1 正文」，或先发「#1」把它设为收件人。）`；`任务 <agent>：…` 行为不变（也新建，但没有并行提示以外的差别）。要把话接着说给 #1，只能用 `#1 正文` 或先 `#1` 设收件人。日志对照 `task: dispatch:` / 新编号。

**派发回执的文案（2026-11-18 统一）**：无论列表里有没有别的任务、有没有写 agent 名，回执都是 `✅ 已派发任务 #N（agent 执行）。需要你决策或中断时我会主动找你；看进展发「任务列表」，结束发「结束任务 N」。`——**不带编号的 `✅ 已派给工作机执行…` 已经没有了**；也**不再**写「回话发「#N 正文」」（那句在任务自己的就绪推送里）。看到老文案说明 daemon 是旧版本。

**任务输入不再限于纯文本（2026-11-16 起；2026-11-09 的「只收文本」已作废）**：带图片/文件/视频/语音的消息仍**不会**因为写成「任务：…」就进任务侧（`isFastLane(text, facts, attachmentCount)` 拒绝带附件的消息，`shouldResumeInBrainQueue` 也不把带媒体的消息塞进 waiting 任务）——**没有收件人时它一律交给对话大脑**。要给任务传文件，先设**收件人**（见下条），或仍把路径写进任务正文让 worker 用文件工具自己读。

**收件人模式：把图片/文件发给 worker（2026-11-16 新增）**：先 `#1`（或 `发给任务 1`）→ 应收到 `✅ 已把 #1 设为收件人…`；接着发一张图 → 回执 `📎 已把收到的附件交给 #1…`，**不能出现大脑的回合**（日志是 `media-route: buffered N attachment(s) for #N (total M)` 一类的入队路径，不是 `turn start`）；再发一句文字「看看这张图」→ 任务侧收到一个带 image 块的回合，回答能说出图片内容说明；日志有 `… 不支持图片输入，N 张图已改成文字说明（task=<key>）`，可据此判断是「降级说明」还是「图丢了」），说明，不是 `-32602` 重试）。纯文件则验证 prompt 里有 `<账号>/media/inbound/` 下的绝对路径、文件存在且大小正确。**连发多张再立刻发文字**：几张图应进同一个回合（日志见 `media-route: 等后到的附件 <ms>ms（#N）`，说明防抖窗口生效；`WEMIND_MEDIA_FLUSH_DEBOUNCE_MS=0` 可关掉对比）。再验：`好了` / `就这样` 单独发出 → 立即提交（不需要额外文字）；`问大脑：现在几点` → 走大脑、**之后仍留在收件人模式**；`回到大脑` → 回执 `🏠 好，之后的文字和附件交给大脑。`，之后发图重新走大脑；不设收件人直接发图 → 仍走大脑（回归护栏）。静置 `WEMIND_MEDIA_RECIPIENT_TTL_MS`（默认 180s = 3 分钟）→ 回执 `⌛ 提醒：收件人 #1 已超时自动取消，之后的文字和附件交给大脑。` 并另起一行说明附件去向（`📎 超时前收到的 N 个附件已交给 #N。`；交不出去时是 `没能交给 #N。` 加原因），最后附一行「这是定时器单独发的提醒，不是对你上一条消息的回复」，且期间攒的附件会被尽力补交一次。日志对照 `media-route: recipient #N expired for <user>`。换收件人时若有暂存附件，日志应出现 `media-route: deliver to #<旧任务> attachments=N images=M`，并回执「📎 已先把 N 个暂存附件提交给 #<旧>」；`结束任务 N` 时有暂存则回执带「（还有 N 个暂存的附件没有提交，已一并丢弃。）」。这四个入口（换收件人/回到大脑/超时清扫/收件人提交）都走同一条 `deliverPending()`，日志里没有 `media-route: deliver to` 就说明附件没被交出去。**向「待继续」的任务投递**（`tasks.json` 里 `status: interrupted`）应看到 `media-route: deliver to #N note: ⏳ 正在按 #N 号任务续跑…`，**不能**是 `failed:`——后者说明又被「返回值非空」误判了。

**worker 结果里发媒体（2026-11-16 新增）**：派一条任务，要求它生成本地图片并在结果里写 `![](绝对路径)`、再附一个本地文件 `[附件](file:///绝对路径)` → 微信端先收到图片、再收到文件、最后是剩余文字（日志 `sent image:` / `sent attachment (file…)`），图片与文件各占一条连发额度。再派一条让它引用 `[附件](file:///…/account.json)` → 应被敏感名单拦下，正文里保留原路径并说明；只有先发「允许敏感文件」才放行。同一用户连开两条任务、让它们几乎同时结束 → 推送顺序应与结束顺序一致（按用户串行，不因媒体解析快慢乱序）。

### 图片与其它入站媒体

- 发一张图 → 支持 image 的 agent 应能描述；不支持（如 DSH 官方）应被友好拦截，而不是反复 `-32602` 重试。
- 看 `promptCapabilities.image`：`wemind brain check` 不打印能力，跑 `scripts/acp-probe.mjs` 看 `initialize`。
- **文件/视频/无转写语音（2026-11-09）**：给 bot 发一个文件、一段视频、一条语音 → prompt 里应带 `<账号>/media/inbound/`（`managed` 才是 `<managed>/media/inbound/`）下的本地绝对路径；文件确实存在且大小正确（语音是 **WAV**，24kHz 单声道）。有微信转写的语音不发附件，直接按文本进 prompt。
- **引用消息（2026-11-09）**：回复某条文本消息 → prompt 里应有 `[引用消息] 标题 | 正文`；只带 `svr_id` 的引用给「内容未缓存」占位，不报错（引用正文缓存暂未实现）。**只引用、不输入正文**（2026-11-10）→ 微信应收到一条明确提示「请把要说的话一起打出来」，不是零反馈；`daemon.log` 有 `message without usable content`，且不会多烧一个模型回合。
- **出站文件/视频（2026-11-09）**：让大脑回复一行 `[附件](file:///<绝对路径>)`（或 `[文件](...)` / `[视频](...)`；路径含 `)` 用 `[附件](<...>)`）→ 微信应收到对应文件/视频；路径不存在、是目录、超过 `WECHAT_OUTBOUND_FILE_MAX_MB`、命中敏感文件 denylist（`account.json`/`state.json`/`.env`/密钥/副本里的凭据副本（如 `brain-home/.credentials.yaml`）/`.auth/user`/`~/.claude/settings.json` 等），或是 `file://host/...`/UNC 网络路径（含软链接目标）、Windows `account.json::$DATA` 数据流时，回复里应有失败说明而不是静默丢附件。
- **敏感文件临时放行（2026-11-09）**：先让大脑发 `account.json` → 被拒，回复附注「被敏感文件名单拦下（回复「允许敏感文件」可补发）」；回「允许敏感文件」→ 之前那个附件直接补发（日志 `sent pending attachment (... 敏感文件已临时放行)`），无需大脑重发；也可以先发「允许敏感文件」再让大脑发（日志 `sent attachment (... 敏感文件已临时放行)`）。窗口过期或重启 daemon 后再发 → 恢复 `拒绝发送敏感文件`。窗口内 `file://attacker/...`、`::$DATA`、超 25MB 仍应被拒。
- **工具进度（2026-11-09）**：让大脑跑一条慢命令（例如连续几次 PowerShell `Start-Sleep`）→ 微信里应看到**文本**「🔧 步骤 N 开始」；只有耗时 ≥10s 的工具才会再出现「✅ 步骤 N 完成」，短命令只有开始一条。结构化 item（`TOOL_CALL_START=11`/`TOOL_CALL_RESULT=12`）默认关闭：官方虽然定义了它，但微信客户端不渲染（服务端 200/空响应/不分配 `message_id`，第三方 SDK 与 galley 均复现）；设 `WECHAT_TOOL_PROGRESS_ITEMS=1` 可提前启用（代码已对齐 `FINISH` + `run_id`，且不占连发额度、不顶替 5s/15s 固定提示；item 发送失败回退的文本仍计一条额度）。
- **「正在输入」续命（2026-11-10）**：跑一个长回合 → 微信里「正在输入」应持续可见；`index.ts` 的 keepAlive 与 `task-manager.ts` 的每轮续命都是每 5s 一次（1.6.0 曾用 3s，已改回），发消息顶掉 typing 后送达即补一次。**发消息后的瞬时闪烁不可避免**，验收时不要把它当成回归。
- **uint64 消息 ID（2026-11-09）**：连发两条消息，日志/`state.json` 的 `lastMessageId` 必须是字符串且两条 ID 不同；旧版会舍入成同一个数。

### MCP

```text
MCP
加载 <名>
<发一条需要该工具的消息>
卸载 <名>
```

期望：下一条消息生效；`wechat` 被拒绝。

---

## 7. 验收清单

| #   | 项                             | 通过标准                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 构建/单测                      | 全绿                                                                                                                                                                                                                                                                                                                                                                  |
| 2   | `brain check`                  | `initialize + session/new` 成功                                                                                                                                                                                                                                                                                                                                       |
| 3   | 单轮                           | 日志 `prompt ok`，微信收到非空回复                                                                                                                                                                                                                                                                                                                                    |
| 4   | 多轮                           | 重启后追问，上下文还在（load/resume）                                                                                                                                                                                                                                                                                                                                 |
| 5   | 新会话                         | `新会话 [名字]` 后旧上下文清空、列表可见                                                                                                                                                                                                                                                                                                                              |
| 6   | 自愈                           | 杀进程后下一条能重建并恢复                                                                                                                                                                                                                                                                                                                                            |
| 7   | 长任务                         | 不因首帧误杀；进度不刷屏                                                                                                                                                                                                                                                                                                                                              |
| 8   | 反向请求                       | 有则应答，不卡死                                                                                                                                                                                                                                                                                                                                                      |
| 9   | 图片                           | 按 agent 能力工作或友好拒绝                                                                                                                                                                                                                                                                                                                                           |
| 10  | MCP                            | 加载/卸载生效；`wechat` 禁止                                                                                                                                                                                                                                                                                                                                          |
| 11  | worker                         | 派发/中断/继续可用（多任务见 §7.1）                                                                                                                                                                                                                                                                                                                                   |
| 12  | 多账号                         | token/会话指针/overlay/工作区按账号隔离；`direct` 下 Agent 真实配置/技能/记忆/会话库按设计共享                                                                                                                                                                                                                                                                        |
| 13  | 热切换                         | 不重启 daemon 换大脑，在途回合跑完                                                                                                                                                                                                                                                                                                                                    |
| 14  | 切换回滚                       | 坏 bin（**存在但不是 ACP agent**）被拒，旧大脑继续答，`brain.json` 未变                                                                                                                                                                                                                                                                                               |
| 15  | 多任务并行                     | 两条不同 agent 同时跑且都出结果                                                                                                                                                                                                                                                                                                                                       |
| 16  | 任务上限                       | 第三条被拒且提示清楚（CLI 答复＝拒绝原因，不是「已派发」）                                                                                                                                                                                                                                                                                                            |
| 17  | 中断续跑                       | 重启后标「待继续」，回「继续」接上                                                                                                                                                                                                                                                                                                                                    |
| 18  | 会话四件套                     | 列表 / 恢复 / 重命名 / 删除 与权限都对                                                                                                                                                                                                                                                                                                                                |
| 19  | 交接                           | 摘要只带上一次，切回来源不带上                                                                                                                                                                                                                                                                                                                                        |
| 20  | CLI 热切换                     | `wemind brain switch` 在 daemon 运行时免重启生效                                                                                                                                                                                                                                                                                                                      |
| 21  | 入站富媒体                     | 文件/视频/无转写语音落盘到 `<账号>/media/inbound/`（`managed` 才是 `<managed>/media/inbound/`），prompt 带绝对路径；有转写语音按文本处理                                                                                                                                                                                                                              |
| 22  | 引用消息                       | 引用后 prompt 带 `[引用消息] 标题                                                                                                                                                                                                                                                                                                                                     | 正文`（或占位），不中断回合；只引用不输入正文时收到明确提示，不零反馈 |
| 23  | 出站附件                       | `[附件]`/`[文件]`/`[视频]` 送达；非法/敏感/超限路径有失败说明                                                                                                                                                                                                                                                                                                         |
| 24  | 工具进度                       | 默认发文本「步骤 N」；`WECHAT_TOOL_PROGRESS_ITEMS=1` 才发结构化 11/12（客户端目前不渲染）                                                                                                                                                                                                                                                                             |
| 25  | 消息 ID 精度                   | 连发两条，`state.json` 的字符串 ID 不同、不丢消息                                                                                                                                                                                                                                                                                                                     |
| 26  | 正在输入（typing）             | 长回合里「正在输入」持续可见；每 5s 续发，发消息后立刻补一次                                                                                                                                                                                                                                                                                                          |
| 27  | 终端等效                       | 在终端改真实 Agent 配置/技能/记忆后，下一条微信消息可见；会话历史与终端共用（默认 `homeMode=direct`）                                                                                                                                                                                                                                                                 |
| 28  | 微信侧 overlay                 | `wemind config wechat edit <agent>` 只改 `<账号>/agent-overrides/<agent>.json`（`mcp.disable` / `mcp.extra`），真实配置不变；新会话生效                                                                                                                                                                                                                               |
| 29  | 默认工作区                     | brain/worker 分别使用 `<账号>/workspace/{brain,worker}`；`wemind workspace set <绝对路径> --role brain\|worker` 后已有会话 cwd 不变、新会话用新目录                                                                                                                                                                                                                   |
| 30  | worker MCP 有效集（managed）   | 真实 catalog + overlay `mcp.extra` − `wechat` − `WEMIND_WORKER_MCP_EXCLUDE` − `disabled:true` − overlay `mcp.disable`；`direct` 由 Agent 自己加载真实配置，WeMind 不写 `mcp.json`                                                                                                                                                                                     |
| 31  | 配置热重载（三态，2026-11-15） | `wemind config reload` 重新读取 Agent 配置、重新 seed 槽位并重启大脑；无回合时回执「常驻大脑已重启」并当场生效；brain 有回合在跑时日志记「等当前回合结束再重启大脑」、回执明确说「重启已排队到回合结束」、回复不中断，`<账号>/runtime.json` 出现 `pendingReload:{reason,at}`，回合结束后标记被清；切脑进行中回执说「没有重启」并提示重试；daemon 未运行时命令返回非零 |

### 7.1 控制面九项（1.2.0 新增，手工）

按顺序跑；每项都**先看 `wemind list` + `wemind brain`**，再看微信答复。日志关键字：`switch`、`drain`、`warmup`、`rollback`、`pool`、`reap`。

**① 切脑（`wemind brain switch <agent 名>` / 微信 `切换大脑 <agent 名>`）**

1. 记下当前大脑（`wemind brain`）；
2. 切换到一个**已装且能起**的另一个 agent；
3. 期望：答复两段（「正在切换…」+「已切换」）；`brain.json` 已更新；**daemon pid 不变**（没重启）；下一条消息由新大脑答。

**② 切脑失败退回**：把目标 agent 的 bin 改成一个**存在的可执行文件、但不是 ACP agent**（如 `cmd.exe` / `/bin/true`，或随便一个会立刻退出的程序）：`wemind brain set <agent 名> --bin <该文件绝对路径>`（**不要**手改 `brain.json`，也不要加 `--restart`），再 `wemind brain switch <该 agent 名>`。

> ⚠️ **别用「不存在的路径」做这一步**：`preflightSwitch()` 会用 `locateBin()` 先判二进制能否解析，解析不到就**直接回 `❌ 找不到…`**——既不 spawn、也不碰磁盘，走不到回滚分支。而 `brain set <agent> --bin <不存在路径> --restart` 更糟：它先把坏 bin **落盘**再重启，daemon 启动时 `seedSlots()` + `agentProblem()` 判定不可用 → 以 `BRAIN_CONFIG_EXIT_CODE = 78` 退出，后台守护进程按约定**停止自动重启**（`brain.json` 已被写坏，得手工改回来）。

期望：答复写明「切换失败，已退回原来那个「旧大脑」」（`brain-switch.ts` 的 `runSwitch` 在 `warmup()` 抛错后 `restart()` 清半截进程并返回这句）；`brain.json` **未被改写**（持久化放在最后，成功才写）；旧大脑**还能继续答**（下一条消息即验证，会自动重建旧大脑并从磁盘恢复上下文）；`wemind brain` 显示的仍是旧大脑。收尾时把 `<agent 名>` 的 `--bin` 覆盖清掉（`wemind brain set <agent 名> --bin <原来的正确路径>`，或删 `brain.json` 的 `presets` 段）。

**③ 多任务并行**：`任务 kiro：…` + `任务 opencode：…` 同时发出（或微信端 `任务 <agent 名>：正文` 两条）。

期望：两条都出结果；`wemind task-list` 显示两行不同 agent；`wemind list` 显示池里有对应进程。

**④ 任务上限**：把 `WEMIND_MAX_WORKERS` 调成 2，派第三条。

期望：**派发时**即被拒并提示上限（不是静默排队）；已跑的两条不受影响。**CLI 的答复必须是那句拒绝原因**（`⚠️ 任务 #3 没起得来：…上限…`），不能报「已派发」——这条答复由 daemon 在 `acquire` 之后写进 `task-out/<命令 id>.json`（1.2.0 补的回结果通道，见 `docs/机制与协议说明/本地双入口-命令派发与查看回复.md` §3.1b）；`task-reply 9 "…"` 回复一个不存在的编号时同理，应回「没有 #9 号任务」而不是「已发送」。若 daemon 是**旧版本**（不写答复），CLI 会退回「已发送…」并附一句「没等到 daemon 答复」——这也是预期行为，不是故障。

**⑤ 任务中断续跑**：派一条长任务 → 跑到一半 `taskkill /PID <daemon> /T /F`（或 `wemind stop <key>`）→ 重启 daemon。

期望：`任务列表` 显示该任务「待继续」；回「继续」（或 `#n 继续`）**才**拉进程续跑，上下文接上（worker 首条指令里应含「你上一轮的最后输出」+ 上次摘要；任务没有 `lastOutput` 时这段整段不出现）；agent 不支持恢复时给「这次接不上」这类诚实文案（并指出重试无效、要重来就结束这条任务后重新派），**不**假装成功；编号不归零（新任务编号接着排）。

**⑥ 会话四件套**：会话 A 塞暗号 → `新会话 测试2` → `会话列表` → `恢复会话 <序号>` → 问暗号。

期望：暗号回来；列表里 `←当前` 指对了；`恢复会话` 一个不存在的 id → **失败且当前会话不变**（严格恢复，不回退新建）；`删除会话` 删当前会话后，下一条消息开新的；非 owner 用户只看得到自己的会话。

**⑦ 交接**：在当前大脑聊几轮 → `交接` → `切换大脑 <新 agent>` → 问一个**只有旧上下文能答**的问题。

期望：新大脑答得出；`handoff.json` 已清除（第二条**不再**重复带上）；切**回**来源大脑时摘要不带上（留着下次切走用）。

**⑧ CLI 热切换**：daemon 在跑时执行 `wemind brain switch <agent 名>`、`wemind brain set <agent 名>`（纯 agent 名，应等价于热切换）、`wemind session new/list/rename/delete`。

期望：全部经控制桥生效（`control-out/<id>.json` 有应答、`control-inbox/` 排空）；微信里 `会话列表` 能看到 CLI 改的名字；**故意切到一个坏 bin 的 agent**（同 ②：指向一个存在但不是 ACP agent 的可执行文件，**不要**用不存在的路径，也不要带 `--restart`）→ 答复「已回滚」且 `brain.json` **未变**（`brain set` 这条会说清「没有写入磁盘」）。对**旧版** daemon：需要 daemon 执行的命令（`session new`/`resume`、`brain switch`、`brain set <agent 名>`）应在**发出前**拒绝并给出 `wemind stop <key> && wemind start <key>`，`session list`/`rename`/`delete`/`task-list` 照常（list 附一行说明）——两者都不算失败，算预期行为。

**⑨ 切换窗口内 stop**：切换刚答复成功、约 1 秒内执行 `wemind stop <key>`，然后 `wemind list` / 任务管理器看有没有残留 ACP 子进程。

期望：**已知窗口**，可能漏杀新起的 ACP 子进程——记录现象即可，不要当成新缺陷；下次 `start` 前手工确认没有孤儿。

### 7.1b brain 主动派活（2026-11-30 新增，手工）

先确认 brain 已自动挂上控制 MCP：发「新会话」，看 `daemon.log` 的 `session/new` / `session/load` 有 `mcp=[… wemind_control]`；没有就检查 `WEMIND_CONTROL_BRAIN` / `WEMIND_CONTROL_MCP` 是否为 `0`，以及当前是否用构建后的 `dist/cli.js` 启动（源码 `.ts` 启动不会注入）。

1. **直接派发**：在微信里让 brain 做一件明显适合 worker 的复杂任务（例如「帮我检查这个目录的测试并修掉失败」）。期望：brain 不再自己开干，而是最终回复一条「已经把「…」交给后台任务 #N 执行了…10 秒内回复「拒绝」…」（工具返回的 `MUST_SEND_VERBATIM` 标记下方那段）；`任务列表` 先显示 `#N ⏳ 待开始`，10 秒后变 `▶️ 运行中`；worker 结果正常推回。
2. **10 秒内拒绝**：重复第 1 步，在通知后 10 秒内回「拒绝」。期望：回「好，已取消后台任务 #N，我接着做。」；`任务列表` 里没有 #N，也没有对应的 worker 进程；brain 在同一条对话里继续做，不用用户再发一遍原话。
3. **收件人模式下拒绝**：先设收件人（`#N 正文` 或 `发给任务 N`），再让 brain 派一条新任务，然后回「拒绝」。期望：仍按拒绝处理，不会把「拒绝」当成收件人的正文。
4. **重启丢弃 pending**：派发后 10 秒内 `wemind stop <key>`，再 `wemind start <key>`。期望：`任务列表` 里没有这条任务，也不会出现「待继续」；编号不回退。
5. **关闭自动派发**：`wemind config delegation off` 后让 brain 做复杂任务。期望：brain 在当前对话里自己做，不出现派发通知；`config delegation` 显示 `off`。测完改回 `auto`。
6. **同一回合多条 pending**：让 brain 连续派两条，确认两条通知都出现、`拒绝` 只取消最后一条，另一条过 10 秒后启动。
7. **外部 MCP 不受影响**：`delegation: off` 时用 `wemind control-mcp print-config` 配一个 HTTP 客户端，调 `wemind_task_dispatch`。期望：仍能直接派发（`origin: mcp`），不经过 10 秒窗口。
8. **只收到一条派发通知**：让 brain 派发后观察微信；期望只有 brain 的那条「#N + 10 秒拒绝」最终回复，没有 daemon 或 brain 再补的第二条。如果 brain 还回答了别的问题，可以多一条正文，但不应复述 #N/摘要/10 秒规则。
9. **任务结果标题带编号**：worker 完成后看结果第一条；期望是 `🤖【任务 #N】`，第二行才是 worker 正文。worker 正文即使以 Markdown `#` 开头，也不能被误读成任务编号。

### 7.2 历史待实测清单（结论见 7.3）

下列问题当时**没有**静态答案。绝大部分已在 §7.3 实测并写进对应文档；本表保留作为复验清单，不要再把「表里还列着」当成「尚未测」——只剩 §7.3 中标明的少数未单独测项（如 `session/load` 途中强杀）仍开放（qoder 任务续跑已于 2026-10-27 实测）。

| #   | 问题                                                                                        | 怎么测                                                   | 结论影响                                                      |
| --- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | ACP 是否有 `session/delete`                                                                 | `scripts/acp-probe.mjs` 或手发该 method，看是否 `-32601` | 「删除会话」到底能不能删 agent 侧存档（当前按「不能」设计）   |
| 2   | 各 agent `session/load` 是否回放历史帧、规模多大                                            | 长会话 load 后看帧数与耗时                               | 恢复会话的等待时长与提示文案                                  |
| 3   | 各 agent 冷启动 `initialize`/`session/new` 真实耗时                                         | 空 HOME 起一次计时                                       | 对 `REQ_TIMEOUT=30s` 的余量；是否要给 agent 加 `reqTimeoutMs` |
| 4   | 多任务并行时两条以上 `sendNotice` 是否撞 `ret=-2`                                           | 真机微信并发派 2–3 条任务                                | 进度/结果推送是否需要进一步退避                               |
| 5   | Windows `taskkill /T /F` 在 `session/load` 途中、以及**杀池中某个特定进程**时的行为         | 分别在 load 中、空闲时杀单个 pid                         | 回收策略与孤儿检测                                            |
| 6   | 同一 agent 两个进程共用配置目录是否互踩（kiro/opencode/qoder 各一次）                       | 同 agent 并发两条任务                                    | 是否要禁止同 agent 并发                                       |
| 7   | 被强杀后各 agent 能否 `session/load\|resume` 回该任务会话（kiro/opencode/qoder/DSH 各一次） | ⑤ 的做法，四家各跑一遍                                   | 「重启后续跑」的**可行边界**                                  |

### 7.3 实测结论（2026-10-29，本机；deepseek DSH 0.2.1-rc.2 / opencode 2.0.32 / qoder 1.1.78；cline 3.0.74 于 2026-10-30 补测）

测量脚本：`%TEMP%\acp-measure.mjs`（起真进程 → `initialize`/`session/new` 计时 → 一轮 prompt → 在新会话上探 `session/delete` → **强杀** → 新进程 `session/load`，失败再 `session/resume` → 数回放帧 → 用第二问验证上下文是否还在）。三家全程**零反向请求**。

| #   | 结论                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **`session/delete` 存在性两家有、一家无**：opencode **有**（~8ms）、qoder **有**（130ms）；DSH **没有**（`-32601`）。当前实现「删除会话只删登记项、不动 agent 侧存档」因此仍是唯一可移植的默认；opencode/qoder 侧日后可以做成真删，但要有「删失败就只删登记项」的降级。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2   | **`session/load` 回放**：opencode **857ms / 2 帧**、qoder **804ms / 3 帧**；DSH 无 `session/load`，`session/resume` **195ms / 0 帧**。回放帧在无 prompt 时本就被丢弃（`acp-brain.ts`），不会突然冒出旧正文；恢复等待远小于超时，不需要额外提示。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 3   | **冷启动**：DSH `initialize` **5834ms**（同进程第二次 2213ms）、`session/new` **50ms**；opencode `initialize` ~650ms、`session/new` ~800ms；qoder **1718ms / 1493ms**。全部远小于 `REQ_TIMEOUT=30s` → **暂不需要给 agent 加 `reqTimeoutMs`**。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 4   | **多任务并行推送到微信**：opencode + qoder 两条任务并行、结果都送达，**没有观察到限流型 `ret=-2`**。真机上出现的 `-2` 全部属于「daemon 重启后、用户下一条消息之前」的旧 `context_token`（见下方 7.4）——那条已修。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 5   | **`taskkill /T /F`**：强杀 daemon 后后台守护进程 5s 内拉起新 daemon；`wemind stop` 一次杀光 watchdog + daemon + worker，**无孤儿**。**「`session/load` 进行中强杀」与「杀池中某个特定 pid」未单独测**。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 6   | **同 agent 并发**（opencode 两条）：两轮都完成，一轮样本内**没有**观察到配置目录互踩；长期风险仍需留意（等价「两个终端同目录跑」）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 7   | **强杀后接回原任务会话**：**DSH（`session/resume`）与 opencode（`session/load`）实测能接回同一 sessionId**；qoder 在切脑场景能复用旧会话。qoder 的**任务**中断续跑已实测（2026-10-27，1.1.78：`session/load ok`，STEP-A/STEP-B 产物齐全，见 `docs/接入方案/接入-Qoder.md` M3-3）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 8   | **Cline 3.0.74（2026-10-30）**：`initialize` 声明 `loadSession:true`、`image:true`、3 个 authMethods；`session/prompt` 首帧 **4.1s** / 首字 **4.4s**（带 thought 帧）；带图 prompt：**声明 `image:true` 但实际丢弃**（ACP `prompt` 的 `de()` 只保留 text 块；2026-10-31 真机模型只看到「用户发来一张图片」文字）→ 定义 `images:false`；**强杀后 `session/load` 成功、上下文保留**（PINEAPPLE，首字 2.1s）；`session/close` **不存在**（`-32601`，WeMind 不调用）；全程 0 反向请求；`session/new`/`load` 的 `mcpServers` 参数**只存不用** → MCP 必须走配置文件。认证：自定义 provider 由内置 adapter 的 `env.derive`（`clineCredentialEnv()`）从 `providers.json` 自动派生 `CLINE_PROVIDER`/`CLINE_API_KEY`（2026-10-31 补；显式 env 优先），OAuth 走 Cline 自己的 restore；`models.json` 必须同步进副本（缺它会回退 `gpt-4o`，真机 #16 复现、补文件后 #17 成功）。 |

### 7.4 真机踩到的坑：重启后旧 `context_token`（2026-10-29 已修）

现象：`taskkill` daemon（或 `wemind stop` 后再 `start`）之后，**在微信没发新消息之前**跑完的任务，结果一条都收不到；`daemon.log` 里是：

```text
send -2(限流或token失效) → 退避 1.5s 后重试
send error: [sendMessage] errcode=-2 ... (prepare failed)
```

三条都失败（长结果、短结果、失败提示各一条），重试也没用——`reply()` 的重试传的还是同一个旧 token，`sendOrdered` 又把错误吞成了日志。根因不是长度也不是限流：**`state.contextTokens` 是从磁盘恢复的，重启后仍是上次运行的 token；新 token 只有该用户发来下一条消息时才到**。

复现：`wemind stop <key> && wemind start <key>` → 不在微信发消息 → 本地 `wemind task "…"` 派一条短任务 → 等它跑完 → 结果没到（修复前）。修复后同样的步骤：日志出现「`send -2（旧 token）→ 挂起，累计 N 条`」→ 在微信发任意一条消息 → 日志「`新 token 已到 → 补发挂起消息 N 条`」→ 补发真的到达（排在那一批消息触发的进度/答案之前）。挂起只在「该用户本进程还没发过消息」时有意义（此后 `-2` 按限流处理、不挂起）；队列只在内存、每人上限 20 条、每轮最多补发 5 条且不越过本回合留给答复的额度、同一条最多补发 3 次（超过放弃并记日志）；daemon 再重启一次队列会丢，但结果仍在 `tasks.json`/`任务列表`。

### 7.5 真机踩到的坑：provider 报错的任务吞掉日常消息（2026-10-29 已修）

现象：一条任务失败在**模型/账号侧**（余额不足）之后停在「等你回复」，而「谁在等就喂谁」会把用户之后的**每一条无编号消息**都送进那条任务——每次又白失败一轮，日常对话也断了。真机复现就是「DeepSeek 余额不足期间派一条任务，然后发『在吗』」：`在吗` 没进大脑，任务又 push 一条同样的失败提示（所以微信里会看到**两条一模一样的**「中断了（执行出错）」，那不是重复发送、是两次不同的失败事件）。

修法：`task-manager.ts` 的 `providerIssue()` 认出这类错误（额度/余额、密钥鉴权、计费、模型不存在）→ 该任务**直接转「待继续」**（不在 `liveTasks` 里 → 不再接管无编号消息）→ 账号修好后回「继续」/`#n 继续` 续跑。**限流（429/rate limit/overloaded）不在这一类**（等一会儿重试就会好，仍停在「等你回复」），所以判据里限流的判断**优先**——Google 的按分钟 429 写的是「Quota exceeded … requests per minute」，只按关键字会把限流误判成额度问题；**认不出的一律按老规矩**——宁可多抢一次，也不把偶发失败误判成账号问题。同一次修复把续跑前缀改成中性文案（原先写死「daemon 重启时中断了」），并统一提示「先核对上一步是否已产生副作用」。**2026-11-02 起 waiting 本身也不再接管任意无编号消息**（改为默认归大脑、任务必须显式寻址），本条保留为历史复盘。

复盘要点：这条坑**只有真机、只有真实失败**才会暴露——离线 e2e 的假 agent 从不回 provider 错误，单测也只覆盖到「失败后停在 waiting」。凡是「状态机决定消息去哪」的改动，验收都要带上「失败之后**下一条无关消息**的去向」这一问。

实测（2026-10-29，本机真 daemon + DSH 余额不足）：重启 daemon（顺带把上一版留下的 waiting 任务 #12 读回成「待继续」）→ 本地派 #13 → 日志 `w1 ← session/prompt#4 ERROR … Insufficient Balance` → `task 13 turn failed: …` → `任务列表` 显示 `#13 [deepseek] 待继续 · 0 轮`，最近输出是「中断了（**额度/余额不足**）。这类错误重试也不会好——修好后回复「#13 继续」…」；`workers.pid.json` 为空、无残留 `dsh` 进程（失败时 `ask()` 已 `kill()` → `release()` 把死连接摘出池，不会留死壳被下一条任务复用）。

### 7.6 Claude Code 探针结论（2026-10-30/31，claude-agent-acp 0.99.1 / Claude Code 2.1.314，Windows）

| #   | 结论                                                                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **`initialize`**：`loadSession: true`；`sessionCapabilities.resume/close/delete/fork/list`；`promptCapabilities.image: true`、`embeddedContext: true`；`mcpCapabilities: { http: true, sse: true }`——**没声明 stdio，实测可用**。  |
| 2   | **`session/new`**：`modes` = `default / acceptEdits / plan / auto / bypassPermissions`；`configOptions` = `mode / model / effort / ultracode`。                                                                                    |
| 3   | **`session/set_mode bypassPermissions`**：返回 `{}`（成功）；之后 MCP 工具调用**0 反向请求**。不设该模式时 MCP 工具会触发 `session/request_permission`，宿主默认 yolo 放行（`WEMIND_ACP_AUTO_ALLOW=0` 时回 `cancelled`）。         |
| 4   | **MCP（stdio）**：假 MCP 的 `echo` 以 `mcp__probe__echo` 暴露并被真实调用（`ECHO:hello`）。                                                                                                                                        |
| 5   | **强杀后恢复**：`session/load` 成功，PINEAPPLE 上下文保留。                                                                                                                                                                        |
| 6   | **耗时**：`session/new` ~1.2s、`session/load` ~1.0s、首帧 2–246ms、**首段正文 7.9–11.9s**；一轮 prompt 8–12s。远小于 `REQ_TIMEOUT=30s`，暂不需要 `reqTimeoutMs`。                                                                  |
| 7   | **图片**：能力声明 true；本机用网关时 1×1 PNG 被上游 `400 WorkBuddy: … replace the image` 拒绝——**不是适配器/WeMind 的问题**，换正常模型/网关再验。                                                                                |
| 8   | **真机微信单轮已过（2026-10-31）**：`wemind brain set claude-code` → 微信发一条 → `prompt ok 5381ms` → 回复送达。**仍未单独复测**：重启续聊（`session/load` 真机链路）、`加载 <MCP>`、任务派发；适配器升级后的回归按 §8 重跑探针。 |

### 7.7 pi 探针结论（2026-10-30，pi-acp 0.0.34 / pi 1.4.0，Windows）

| #   | 结论                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **`initialize`**：`protocolVersion: 1`、`loadSession: true`、`promptCapabilities.image: true`；`mcpCapabilities` http/sse 均否。                                                                                                                                                                                                                                                         |
| 2   | **`session/new`**：成功；`configOptions` 有 `model`（select，currentValue = 用户 pi 默认）与 `thought_level`（low/high）。                                                                                                                                                                                                                                                               |
| 3   | **prompt**：首帧 0–3ms、简单问答 4–7s；update 类型 `agent_message_chunk` / `agent_thought_chunk` / `session_info_update` / `usage_update` / `available_commands_update`，工具轮还有 `tool_call` / `tool_call_update`（有 activity 帧，心跳无忧）。                                                                                                                                       |
| 4   | **图片**：接受（`end_turn`）。                                                                                                                                                                                                                                                                                                                                                           |
| 5   | **反向请求**：0（不问权限、不用 fs/terminal 委托）。`ACP_TEST_TOOL=1`：3 次工具调用全部执行、`drift-check.txt` 落盘、0 个 `session/request_permission`。                                                                                                                                                                                                                                 |
| 6   | **强杀后恢复**：`session/load` 成功，PINEAPPLE 上下文保留。                                                                                                                                                                                                                                                                                                                              |
| 7   | **MCP**：pi 读 `<PI_CODING_AGENT_DIR>/mcp.json`（kiro 格式 `{mcpServers}`；`pi mcp list` 可识别）；`session/new` 的 `mcpServers` 被 pi-acp 只存不用 → 预设 `acpMcpServers: false`。                                                                                                                                                                                                      |
| 8   | **真机 E2E 已过（2026-11-01）**：worker 通道 `wemind task --agent pi` → 回复「2」（删掉 worker-home 里的 settings/models 后由 `acquire` 自动重建）；brain 通道微信单轮 → `session/load` → `prompt ok 9705ms` → 回复送达（启动信息未混入）；热切换 pi↔codex 双向成功；微信「任务 pi：…」→ 任务 #27 → 回复「3」。**仍未单独复测**：微信侧 `加载 <MCP>`；适配器升级后的回归按 §8 重跑探针。 |

## 8. 清理 / 回滚

```powershell
wemind stop <key>                 # 一次杀光 daemon + brain + 全部 worker
# 换回大脑（1.2.0）：
wemind brain switch kiro          # daemon 在跑 → 热切换；没跑 → 只写入磁盘，下次启动生效
wemind brain set kiro --restart <key>   # 老写法：写入磁盘 + 重启 daemon（仍可用）
```

清空对话记忆（**不是**回滚，是重置）：

- 删 `<数据目录>/brain-sessions.json`（当前会话表，权威）+ `<数据目录>/session-registry.json`（登记表，派生）+ **该 agent 的真实会话库**：`direct` 去预设的 `realHome`；`managed` 才在 `<副本>/<configSubdir>`（kiro 为空=副本根、opencode `opencode`、gemini `.gemini`、cline `cline`、claude-code `claude`、pi 空=副本根）。DSH 的会话库 `direct` 下是真实 `~/.dsh`，`managed` 下另在 `<账号目录>/agent-sessions/deepseek/`（`isolateSessions`）；要清就按对应模式去真实位置清；
- 单个会话不用删文件：微信里 `删除会话 <序号>` 即可（只删登记项，agent 侧存档仍在磁盘上）。

清空任务侧：

- 删 `<数据目录>/tasks.json`（任务表；删了下条任务编号从头开始）+ `<数据目录>/task-state.json`；
- 残留进程看 `workers.pid.json`；确认没有孤儿 ACP 进程再重跑，否则同 agent 两个进程会共用配置目录。

不要删 `account.json`，除非你要重新扫码登录。

---

## 9. 参考

- [`docs/使用指南/新手教程.md`](../../使用指南/新手教程.md)
- [`docs/使用指南/使用指南-远程任务（worker）.md`](../../使用指南/使用指南-远程任务（worker）.md)（多任务、编号、续跑）
- [`docs/repowiki/05-daemon.md`](../../repowiki/05-daemon.md)
- [`docs/repowiki/06-ACP-大脑与副本.md`](../../repowiki/06-ACP-大脑与副本.md)（槽位 / 热切换 / 会话管理 / 进程身份）
- [`docs/repowiki/07-远程任务-Worker.md`](../../repowiki/07-远程任务-Worker.md)（进程池 / 任务编号）
- [`docs/机制与协议说明/本地双入口-命令派发与查看回复.md`](../../机制与协议说明/本地双入口-命令派发与查看回复.md)（控制桥）
- [`docs/ai/recipes/debug-daemon.md`](debug-daemon.md)
- [`scripts/acp-probe.mjs`](../../../scripts/acp-probe.mjs)

> **日志格式（2026-11-11 起）**：运行日志统一由 `core/logging.ts` 的 `createLogger(scope)` 输出，格式为 `[wemind/<scope>][INFO|WARN|ERROR|DEBUG] …`，全部写 stderr（MCP 的 stdout 仍是 JSON-RPC 通道）；CLI 用户输出走 stdout 的 `print()`，不加前缀、不加级别。本文正文中的日志样例可能省略了级别标记，实际每行都有。`wemind log --errors` 精确认 `[ERROR]/[WARN]` 标记，升级前写入的旧日志仍按关键词兼容。`WEMIND_LOG_LEVEL=debug` 才输出 DEBUG（目前没有 debug 调用点，属预留级别）。
