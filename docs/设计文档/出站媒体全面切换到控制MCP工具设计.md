# 出站媒体全面切换到控制 MCP 工具设计

> **状态**：已实施（2026-12-19，方案含 6 项决策；实现含相对路径与远程文件/视频简单下载）｜ **基线**：`main` @ `51a7229`（2026-12-19）｜ **最后核对**：2026-12-19
>
> **一句话**：复用现有 `wemind_control` 控制 MCP，新增 `wemind_attach_file` 工具，brain / worker 的图片、文件、视频全部通过该工具提交；不再保留 Markdown 链接兜底，拿不到控制 MCP 的 Agent 由用户配置 WeMind MCP 或更换 Agent。
>
> **本文写什么**：目标与已确认决策、现状事实、总体方案、工具契约、能力判定与提示、回合绑定、暂存与出站、链接通道移除与兼容、改动清单、分阶段验收、剩余默认项，以及容易被忽略的点。**不写**逐行实现。

---

## 1. 背景与目标

### 1.1 现状

WeMind 现在 brain（聊天）和 worker（远程任务）的出站媒体只有一条通道，依赖模型在最终回复里写 Markdown：

- 图片：`![说明](本地绝对路径或 http(s) URL)`
- 文件/视频：`[附件](file:///绝对路径)`、`[文件](file:///绝对路径)`、`[视频](file:///绝对路径)`（支持尖括号写法）

daemon 在发送最终回复前解析这些标记，逐个发媒体，再把剩余文本作为最后一条消息发出。好处是任何能输出文本的 Agent 都能用；坏处是模型必须记住约定和转义规则，写错、相对路径、文件不存在、超限、敏感文件被拦时，只能等最终回复发出后靠一段失败说明补救。

控制 MCP（`wemind_control`）已经有一条现成的本机 HTTP MCP 通道：daemon 托管、stdio proxy 转发、Bearer token 鉴权，brain 和 worker 都已经有注入/安装路径。新增的 `wemind_attach_file` 就加在这个现有 server 上。

### 1.2 已确认的决策

用户已明确确认以下决策：

1. **只保留 MCP 工具，不再保留链接兜底**：删除最终回复里的链接媒体解析；拿不到工具的 Agent 提示用户配置 WeMind 控制 MCP 或更换 Agent，不在项目里自动降级。
2. **工具名统一前缀**：使用 `wemind_attach_file`，与现有 `wemind_help`、`wemind_task_*` 等保持一致。
3. **支持远程 URL**：`wemind_attach_file` 的 `source` 除本地路径/`file://` 外，也接受 http(s) URL，图片、文件、视频都支持；第一版做简单实现，不做复杂下载器。
4. **配置型 worker 显式带任务号**：复用现有 `wemind_task_inject` 的 `from_task_id` 约定，不再按活跃回合猜任务归属。
5. **第一版支持相对路径**：按当前回合的工作目录解析；brain 用当前 brain 会话 cwd，task 用 `task.cwd`（没有则用 worker 实际 cwd）。
6. **其余默认项按推荐执行**：回合末暂存、回合内去重、沿用现有路径安全闸门、不主动发系统通知、诊断能力放阶段 3、最终文本里的链接只当普通文本并记录日志。

### 1.3 目标与非目标

| 类别   | 内容                                                                                                                   |
| ------ | ---------------------------------------------------------------------------------------------------------------------- |
| 目标   | brain / worker 的图片、文件、视频统一通过 `wemind_control` 的 `wemind_attach_file` 提交                                |
| 目标   | 支持本地绝对路径、相对路径、`file://` 和 http(s) URL（图片/文件/视频）                                                 |
| 目标   | 最终回复里不再解析 Markdown 图片/附件链接；链接只作为普通文本                                                          |
| 目标   | 会话开始时判断该 Agent 能否拿到控制 MCP，提示可调用工具或提示用户配置 MCP                                              |
| 目标   | 校验前移：路径、存在性、大小、敏感名单在工具调用时立即反馈，失败可让模型纠正                                           |
| 目标   | 发送顺序、连发额度、最终文字保护、失败说明、聊天记录回执保持现有语义                                                   |
| 目标   | 配置型 worker 通过 `from_task_id` 精确绑定到自己的任务回合                                                             |
| 非目标 | 不新建第二个 MCP server；不改变控制 MCP 的认证、端口、runtime 文件机制                                                 |
| 非目标 | 不改 `direct` 模式不写真实配置的约定；不为 direct 配置型 Agent 自动安装 MCP                                            |
| 非目标 | 不支持语音气泡；音频仍按文件发送                                                                                       |
| 非目标 | 远程 URL 下载只做首版简单实现：不设 URL 白名单/断点续传/临时文件管理/重试队列（复用 `assertPublicHttpUrl` 做内网拦截） |
| 非目标 | 不做审批、定时任务、Claude Code Channels 等其它同类方案功能                                                            |

---

## 2. 现状与约束（基线代码事实）

### 2.1 出站媒体现状

- 链接解析与校验：`packages/wechat-daemon/src/daemon/messaging/attachments.ts`。只认显式 `[附件]/[文件]/[视频](绝对路径/file://)`；要求本地绝对路径，拒绝 UNC/NTFS 数据流，`realpath` 后查敏感名单（凭证、agent 配置、`.env`、密钥等），默认单文件 200MB（`WECHAT_OUTBOUND_FILE_MAX_MB`）。代码注释写明「用户明确选择了允许任意绝对路径」。
- 图片解析：`packages/wechat-daemon/src/daemon/messaging/image-reply.ts`。识别 Markdown 图片与裸图 URL，单图 25MB，URL 下载最多 3 次重定向。
- 连发额度：`canSendMedia(sentCount, limit)` = `sentCount < limit - 1`，始终给最终文字预留最后一条消息。
- 统一发送：`packages/wechat-daemon/src/daemon/turn/reply-media.ts` 的 `sendReplyMedia()` 按「图片 → 文件/视频 → 剩余文本」发送，失败项合并成说明附在文本后；被敏感名单拦下的附件记入 `SensitiveAllowStore.rememberPending()`，用户回复「允许敏感文件」时由 `fast-lane.ts:311` 先开窗口再 `releasePendingSensitive()` 补发。
- 回合内核：`packages/wechat-daemon/src/daemon/turn/kernel.ts:335` 在 `replyMode === "reply-media"` 且存在 `draftText` 时调用 `delivery.sendReplyMedia(target, draftText, opts)`；非 `reply-media` 走 `draftMedia` 循环（`:343`）；文本为空且未发出任何媒体时，`status === "ok"` 按失败处理并给失败提示（2026-12-22 起不再补发 `（没有内容）`）。
- 界面约束：微信一条消息不能同时是文本和媒体，所以只能「媒体先、最终文字最后」；连发额度和挂起队列由 `SendPipeline` / `DeliveryService` 统一管。

### 2.2 控制 MCP 现状

- `packages/wechat-daemon/src/control-mcp/server/server.ts`：daemon 内托管 Streamable HTTP MCP，只绑 `127.0.0.1` 临时端口，路径 `/mcp`，Bearer token（每线程随机生成），写入账号目录的 `control-mcp.json`。
- `packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`：`wemind control-mcp proxy` 以 stdio 暴露，`tools/list`、`tools/call` 每次动态转发给 daemon，不缓存工具表；请求头带 `x-wemind-source` 和 `x-wemind-task-id`（取环境变量 `WEMIND_TASK_ID`）。`tools/call` 失败不自动重放，避免重复动作。
- 工具面：`packages/wechat-daemon/src/control-mcp/server/tools.ts` 注册 `wemind_help`、`wemind_whoami`、`wemind_daemon_status`、`wemind_agent_*`、`wemind_task_*`，全部带 `wemind_` 前缀；目前没有媒体工具。
- 说明文本：`packages/wechat-daemon/src/control-mcp/shared/instructions.ts` 的 `CONTROL_MCP_GUIDE`（brain 视角）与 `WORKER_CONTROL_MCP_GUIDE`（worker 视角），通过 MCP `instructions` 下发。
- 注入路径：
  - ACP 投递：`packages/wechat-daemon/src/agents/managed/mcp-brain.ts:439` 的 `activeMcpServers()` / `mcp-worker.ts:184` 的 `workerSessionMcpServers()` 把 `wemind_control` 放进 `session/new.mcpServers`。
  - 配置投递：`applyBrainCopy()`（`mcp-brain.ts:272`）和 worker 副本准备把 `wemind_control` 写进 managed 副本；`direct` 模式真实配置只认用户手动执行的 `wemind control-mcp install --agent <name>`（`control-mcp/config-install.ts`，仅支持有 `realHome` 的配置型 Agent）。

### 2.3 各 Agent 现在拿不拿得到工具

定义来源：`packages/wechat-daemon/src/agents/definitions/*.json` 与默认值 `brain-agents.ts:505`（`mcpDelivery ?? "config"`）；`homeMode` 默认 `direct`。

| Agent                                    | `acpMcpServers`      | `mcpDelivery`         | direct 默认                                      | managed                  |
| ---------------------------------------- | -------------------- | --------------------- | ------------------------------------------------ | ------------------------ |
| claude-code                              | true                 | acp                   | 可达（session/new 注入）                         | 可达（session/new 注入） |
| codex                                    | true                 | acp                   | 可达（session/new 注入）                         | 可达（session/new 注入） |
| deepseek                                 | true                 | acp                   | 可达（session/new 注入）                         | 可达（session/new 注入） |
| copilot                                  | 默认 false           | config                | 默认不可达；真实配置里有 `wemind_control` 才可达 | 可达（副本写入）         |
| pi                                       | 默认 false           | config                | 同上                                             | 同上                     |
| cline / gemini / kiro / opencode / qoder | 未声明（默认 false） | 未声明（默认 config） | 同上                                             | 同上                     |

两个关键事实：

1. **「投递了」不等于「模型真的看见」**。`agent-spec.ts:90-96` 明确写着：`acpMcpServers` 探针只验证 Agent 接受 `session/new.mcpServers`，不代表实际加载；`mcpDelivery` 探针只是根据 `acpMcpServers` 给建议。Copilot 就出现过接受但不加载的情况，所以它走 config。
2. **`direct` 下大多数配置型 Agent 默认拿不到工具**。`direct` 的契约是不改真实配置；用户需要手动执行一次 `wemind control-mcp install --agent <name>`。这是只保留 MCP 工具的主要代价，已确认接受；且 brain 主动派活等功能本来就依赖控制 MCP，并不是新增的一类前置条件。

### 2.4 回合结构与绑定空档

- `packages/wechat-daemon/src/daemon/turn/kernel.ts`：每个回合用 `activeKey = taskId !== undefined ? "task:" + taskId : "brain:" + userId` 注册到 `defaultActiveTurns`（`active-registry.ts`），`TurnHandle` 目前只有 `turnId / recordInbound / stop`。`TurnSpec` 没有 `cwd` 字段。
- brain 主循环是单队列串行，每个账号当前同时最多 1 个 brain 回合；任务 worker 可以多任务并发（`task:<id>` 不同）。
- 控制 MCP 鉴权已带账号 `owner`（`ControlToolDeps.owner` 即用户 id），但回合句柄里还没有暂存入口。
- worker 的 ACP 会话条目 env 里有 `WEMIND_TASK_ID`（`workerSessionMcpServers(ag, rt, dir, taskId)`）；但 worker 进程本身不设任务号（`worker-acp.ts:467` 注释说明连接跨任务复用、环境变量会过期），配置型 worker 的静态条目和 direct 真实配置条目都没有 per-task 信息。
- 因此 `wemind_attach_file` 必须明确回答「这个文件挂到哪个回合」，brain 按 owner 找活跃回合，worker 必须带任务身份（ACP 会话头或配置型 `from_task_id`）。

### 2.5 不可突破的约束

- 不改变 `direct` 不写真实配置的约定。
- 出站附件仍走现有安全闸门：绝对路径、UNC/NTFS 拒绝、敏感名单、临时放行窗口、大小上限。
- 媒体发送仍受连发额度限制，最后一条额度留给最终文字。
- 不破坏「微信一条消息不能同时文本+媒体」的重组方式。
- 不通过 `npm run build` 等方式覆盖运行中的 `dist`；实施后的更新只走 `rebuild` / `upgrade`。
- 方案确认前不动实现代码。

---

## 3. 总体方案

### 3.1 「全面切换到 MCP 工具」具体指什么

| 层面           | 切换后的行为                                                                         |
| -------------- | ------------------------------------------------------------------------------------ |
| 模型侧唯一路径 | 提示只教 `wemind_control` 的 `wemind_attach_file`；不再教 Markdown 图片/附件链接写法 |
| 工具实现       | 复用 `wemind_control`，新增 `wemind_attach_file`；校验与暂存都在 daemon 内完成       |
| 发送管线       | kernel 只把暂存的附件交给统一发送逻辑，不再解析最终文本里的媒体链接                  |
| 不可用场景     | 工具不可达时不降级为链接；提示 Agent 告知用户配置 WeMind MCP 或更换 Agent            |
| 旧链接         | 最终回复中的 `![](...)`、`[附件](file://...)` 等按普通文本处理，不发送媒体           |
| 旧会话         | 重启 daemon 后提示重新注入；必要时按提示版本补发更新，避免旧提示继续教链接写法       |

所以「全面切换」是**物理上只保留 MCP 一条出站媒体通道**，不是主路径切换。

### 3.2 总体流程

```text
会话开始（brain / worker）
  │
  ├─ 能力判定：这个 role + agent + homeMode + MCP 投递方式，工具可达吗？
  │     可达   → 首轮提示：用 wemind_attach_file 发送图片/文件/视频
  │     不可达 → 首轮提示：当前无法发送媒体；告知用户配置 WeMind MCP 或更换 Agent
  │
  ├─ 模型回答
  │     调用 wemind_attach_file(source, kind?, from_task_id?) ──→ 控制 MCP HTTP ──→ daemon
  │                                                                  │
  │                                                    绑定到当前活跃回合（brain / task）
  │                                                                  │
  │                                                    实时校验：路径/存在/大小/敏感名单
  │                                                                  │
  │                                                    暂存到该回合（不发微信）
  │                                                                  │
  │                                                    返回「已接收，将随回复发出」
  │
  └─ 回合结束 finalize
         │
         ├─ 取暂存附件（保持调用顺序，回合内已去重）
         ├─ 按「暂存媒体 → 最终文字」发送；受连发额度限制
         ├─ 失败说明附在文本后；敏感项记入待补发
         └─ 回执写入聊天记录
```

### 3.3 四个关键取舍

1. **复用 `wemind_control`，不新建媒体 MCP server**：注入、token、runtime 文件、config install、proxy 都是现成的；新工具随 daemon 升级自动出现在 `tools/list`，不需要重新执行 `wemind control-mcp install`。代价是控制 MCP 的角色/开关/来源约束需要一起处理，外部来源调用 `wemind_attach_file` 直接拒绝。
2. **只保留 MCP 通道，删除链接兜底**：架构从「两套入口 + 合并去重 + 双模式提示」简化为「一个工具 + 一条发送路径」；代价是 direct 配置型 Agent 必须配置一次控制 MCP，拿不到工具的 Agent 无法回传附件，只能提示用户处理。
3. **工具调用只暂存，不发微信**：立即发送会提前占用连发额度、打断「媒体先、文字最后」的顺序，还可能让最终文字没有额度；暂存到回合末由 kernel 统一发送，工具结果诚实写「已接收」，不写「已发送」。
4. **worker 精确绑定任务**：ACP worker 用会话条目的 `WEMIND_TASK_ID`；配置型 worker 用 `from_task_id` 显式传任务号，与 `wemind_task_inject` 一致。不再按活跃回合猜测，避免多任务并发时挂错回合或发错目标。

---

## 4. `wemind_attach_file` 工具契约

### 4.1 基本信息

- 名称：`wemind_attach_file`
- 归属：`wemind_control` server（brain / worker 都有；external 来源拒绝）
- 标题：`发送文件/图片/视频（随本回合回复发出）`
- 描述要点：把文件、图片或视频加入当前回合的出站队列；不会立即发送，而是随本回合最终回复发出；提交时即校验，错误会立即返回；不支持语音气泡；**不要用 Markdown 链接发送媒体**。
- 注解：`readOnlyHint: false`，`destructiveHint: false`，`idempotentHint: true`（同一回合内同一来源去重）。

### 4.2 输入 schema

```json
{
  "type": "object",
  "properties": {
    "source": {
      "type": "string",
      "description": "本地绝对路径、相对路径（按当前回合工作目录解析）、file:// 绝对路径；或 http(s) URL（图片/文件/视频均可）"
    },
    "kind": {
      "type": "string",
      "enum": ["auto", "image", "file", "video"],
      "default": "auto",
      "description": "auto 按扩展名、URL 路径或 Content-Type 判断；音频按 file 发送；不支持语音气泡"
    },
    "from_task_id": {
      "type": "integer",
      "minimum": 1,
      "description": "仅配置型 worker 使用：任务编号（任务提示首行「你的任务编号是 #N」）。ACP worker 可省略；若传必须与当前任务一致。brain 不要传。"
    }
  },
  "required": ["source"],
  "additionalProperties": false
}
```

说明：

- **支持相对路径**：按当前回合的 `cwd` 解析。brain 用当前 brain 会话 cwd（`session-cwd`，缺省回退 runtime cwd）；task 用 `task.cwd`，没有则用 worker 实际 cwd。解析后仍按本地绝对路径做后续校验；拿不到 cwd 时返回 `RELATIVE_PATH`，提示改传绝对路径。
- `file://` 规范化后按本地绝对路径处理；UNC `file://server/...` 仍拒绝。
- `source=http(s)://...` 支持图片、文件、视频：
  - 图片复用现有 `resolveImageBytes`（重定向限制、远程 25MB 限制）；
  - 文件/视频用首版简单下载：只允许 http/https、最多 3 次重定向、120 秒超时、远程默认 200MB 上限（`WECHAT_OUTBOUND_URL_MAX_MB`），下载进内存；文件名取 URL 路径或 `Content-Disposition`，取不到则用 `remote-file` 加类型扩展名；`kind=auto` 按 URL 扩展名/`Content-Type` 分类；
  - 与图片通道共用 `assertPublicHttpUrl` 校验初始 URL 与每一跳重定向，拒绝本机/内网地址；首版不做 URL 白名单、临时文件、断点续传和失败重试，按 §8.3 的残余风险记录。
- `from_task_id` 只对 `source=worker` 有效；brain 传入返回 `INVALID_ARGUMENT`。ACP worker 已有会话任务号时，传入不一致返回 `INVALID_ARGUMENT`。

### 4.3 校验规则

本地文件校验复用现有函数；URL 下载使用新增的简单下载逻辑，不重写本地校验：

| 检查              | 规则                                                                                                          | 失败错误码                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 参数              | `source` 非空字符串；`kind` 在枚举内；`from_task_id` 为正整数                                                 | `INVALID_ARGUMENT`                                  |
| 相对路径/非法路径 | 本地路径支持绝对路径或相对路径；相对路径先按当前回合 cwd 解析；拒绝 UNC、NTFS 数据流；拿不到 cwd 拒绝相对路径 | `UNSUPPORTED_PATH` / `RELATIVE_PATH`                |
| 文件存在          | 存在且是普通文件（不能是目录）                                                                                | `FILE_NOT_FOUND` / `NOT_A_FILE`                     |
| 大小              | 本地图片 25MB、远程图片 25MB；本地文件/视频 200MB、远程文件/视频默认 200MB（`WECHAT_OUTBOUND_URL_MAX_MB`）    | `TOO_LARGE`                                         |
| 敏感名单          | 沿用现有名单；敏感放行只对 file/video 生效，图片通道始终拒绝敏感文件（即使窗口开着，也不进待补发）            | `SENSITIVE_FILE`                                    |
| 类型              | 本地按扩展名分类；URL 按 URL 路径/`Content-Type` 分类，`kind` 可覆盖；音频归为 `file`                         | `UNSUPPORTED_MEDIA`                                 |
| 远程 URL          | 只允许 http/https；最多 3 次重定向、图片 15 秒 / 文件视频 120 秒超时；下载失败/超时返回明确错误               | `UNSUPPORTED_URL` / `DOWNLOAD_FAILED` / `TOO_LARGE` |
| 数量/总大小       | 单回合最多暂存 20 个（与敏感待补发队列上限一致，可调）；单回合暂存总大小上限 500MB                            | `TOO_MANY_FILES` / `TOO_LARGE`                      |
| worker 身份       | worker 必须能确定任务号（ACP 头或 `from_task_id`）；缺失或不一致                                              | `WORKER_IDENTITY_REQUIRED` / `INVALID_ARGUMENT`     |
| 回合绑定          | 必须能绑定到对应活跃 brain/task 回合                                                                          | `NO_ACTIVE_TURN`                                    |
| 来源              | external 会话没有微信回合可挂，拒绝                                                                           | `EXTERNAL_SESSION_UNSUPPORTED`                      |

敏感文件的特殊处理：校验失败时同时调用 `sensitiveAllow.rememberPending(userId, [{src, kind}])`（复用现有队列），错误文案提示模型告诉用户「回复『允许敏感文件』后会自动补发」，不要在同一回合反复重试。补发仍走 `fast-lane.ts` 现有路径。

### 4.4 返回值

成功（普通 content + structuredContent 都返回同样信息）：

```json
{
  "ok": true,
  "staged": true,
  "kind": "image",
  "name": "report.png",
  "size": 123456,
  "alreadyStaged": false,
  "note": "已接收，将随本回合最终回复发出；未真正发送前请勿假设用户已收到"
}
```

失败：

```json
{
  "ok": false,
  "error": {
    "code": "SENSITIVE_FILE",
    "message": "该文件在敏感名单中，当前未放行",
    "hint": "已记入待补发；请告知用户回复「允许敏感文件」。"
  }
}
```

去重语义：同一回合内按「规范化来源（本地 realpath / URL）+ kind」去重。重复调用返回 `ok: true, alreadyStaged: true`，不重复发送；这让 Agent 在超时重试时不会发两份。同一个文件要故意发多次的场景极少，先按幂等处理。

### 4.5 工具说明与帮助文本

- `CONTROL_MCP_GUIDE`、`WORKER_CONTROL_MCP_GUIDE` 各加一段 `wemind_attach_file` 说明：作用、暂存语义、错误处理、`from_task_id` 用法；不再提链接写法。
- `wemind_help` 的工具清单同步。
- 工具描述本身写清支持本地路径/相对路径/http(s) URL、不支持语音气泡、不要用 Markdown 链接发送媒体，避免模型试错。
- 不改控制 MCP 协议版本（新增工具向后兼容）；proxy 每次 `tools/list` 动态转发，既有控制 MCP 配置条目无需重装。

---

## 5. 能力判定与提示

### 5.1 判定时机与函数

在**会话准备阶段**判定，而不是每个回合临时探测。新增只读函数，建议放在 `packages/wechat-daemon/src/agents/managed/` 下新文件 `control-availability.ts`：

```ts
export type ControlToolsAvailability = {
  role: "brain" | "worker";
  available: boolean;
  via: "acp" | "config-managed" | "config-installed" | "none";
  reason:
    | "disabled" // 对应角色的控制 MCP 开关关闭
    | "acp-session" // acpMcpServers === true，session/new 注入
    | "managed-config" // managed 副本已写入 wemind_control
    | "direct-config-entry" // direct 真实配置里存在 wemind_control
    | "direct-config-missing" // direct 配置型且没装
    | "unknown-agent";
};

export function controlToolsAvailability(
  role: "brain" | "worker",
  ag: ResolvedAgent,
  rt: AgentRuntime,
  dir?: string,
): ControlToolsAvailability;
```

判定顺序：

1. 对应角色控制开关关闭（`controlBrainEnabled` / `controlWorkerEnabled`）→ `available: false, reason: "disabled"`。
2. `ag.acpMcpServers === true` → `available: true, via: "acp", reason: "acp-session"`。
3. `ag.mcpDelivery === "config"` 且 `rt.mode === "managed"` → 检查副本是否写入控制条目；是则 `via: "config-managed"`。
4. `ag.mcpDelivery === "config"` 且 `rt.mode === "direct"` → 读取真实配置（按 agent 的 `mcpConfigFile` / `mcpFormat` 适配器），存在 `wemind_control` 条目且未被显式禁用 → `via: "config-installed", reason: "direct-config-entry"`；否则 `direct-config-missing`。
5. 其他情况 → `available: false, via: "none", reason: "unknown-agent"`。

> 假设/待实测：配置型 Agent 在 managed 模式下是否都实际加载副本里的 `wemind_control`，目前只有已接入的 Agent 有真机记录；这一列在实施阶段按 §10 真机验证补齐。判定为可达但实际没加载时，不降级链接，按配置/兼容问题处理并在接入检查里暴露。

### 5.2 为什么不能只靠「调用时探测」

- MCP 工具是否可见由 Agent 进程决定，daemon 只有「我们有没有把条目投递出去」的静态信息。
- 主动探测（例如每回合发一次试探性工具调用）成本高、污染工具记录，而且很多 Agent 不会主动报告工具清单变化。
- 因此采用「静态预测 + 提示说明 + 用户配置引导」：静态判定决定提示是否教工具；提示明确不可用时告知用户配置 WeMind MCP；运行时没有链接兜底。
- 诊断增强（不在第一版）：记录实际工具调用次数/来源，`wemind agent show` 展示能力判定结果与最近一次 `wemind_attach_file` 调用时间，方便排查「以为能用其实没加载」。

### 5.3 提示文案（两种变体）

抽成共享函数（如 `mediaReplyHint(availability, agentName)`），brain 与 worker 共用：

工具可达时：

```text
发送图片/文件/视频：调用 wemind_control 的 wemind_attach_file 工具（source 支持绝对路径、相对路径（按当前工作目录解析）、file:// 和 http(s) URL；kind 可选 auto/image/file/video）。工具只暂存，随本次最终回复统一发出。配置型 worker（没有自动任务号时）调用时带上 from_task_id（任务编号见首行「你的任务编号是 #N」）。不要用 Markdown 图片/附件链接发送媒体。
```

工具不可达时：

```text
当前会话未接入 WeMind 控制 MCP，无法发送图片/文件/视频。用户要求发送媒体时，请告知用户：
- 配置型 Agent：执行一次 `wemind control-mcp install --agent <agent>`（managed 模式会自动写副本，无需安装；ACP 投递自动注入）；
- 或者切换到能拿到控制 MCP 的 Agent / 模式。
不要用 Markdown 图片/附件链接假装发送，链接不会作为文件发出。
```

要点：

- 不再出现任何链接媒体写法（`![](...)`、`[附件](file://...)`）。
- 工具不可达时不出现 `wemind_attach_file`，避免模型调用不存在工具浪费回合；同时明确告知用户如何配置。
- 具体 Agent 名由 `mediaReplyHint` 填入，避免让模型自己猜命令参数。

### 5.4 提示只发一次带来的问题

- 现有 brain 用 `hintedSessions` 按 sessionId 只注入一次首轮提示（`brain-acp.ts:109`），worker 也有首轮提示（`worker-acp.ts:368`）。
- `hintedSessions` 是进程内 Set，安全更新（`rebuild` / `upgrade`）重启 daemon 后会清空，旧会话下一次首轮会重新收到新提示；这正好覆盖升级后从链接提示切到 MCP 提示。
- 同一进程内能力模式可能变化：用户换了 brain（`brain switch`）、切了 managed/安装/卸载 MCP、升级后工具新增。已提示过的会话不会自动更新；方案是把提示模式纳入记录（如 `hintedSessions` 存 `sessionId → "mcp" | "unavailable"`），同一 session 下次进入时若判定模式变化，补发一条简短更新，而不是重复整段首轮提示。
- worker 任务会话通常随任务重建，按同一机制处理即可。

---

## 6. 回合绑定

### 6.1 身份怎么传

`wemind_attach_file` 不接受收件人参数（用户不出现在 schema 里）；任务号只用于绑定回合，不用于选择收件人。目标由 daemon 根据已认证来源和任务上下文确定，避免模型把文件发给错误的人或挂错回合。

控制 MCP 端点按账号运行目录隔离，鉴权时已确定 `owner`，且 `ControlToolDeps.owner` 就是 WeMind 的用户 id（现有 `listTasks(owner)`、`brainUsageOf(owner)` 都用它）。因此**收件人用户不需要再往 Agent 里注入环境变量**；工具一律只发给已认证的来源所属用户。

| 场景                                          | 请求身份信息                                                                                                                                               | daemon 绑定                                              |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| brain，ACP 投递（claude-code/codex/deepseek） | 认证来源 `source=brain`、`owner`；无 per-turn 头                                                                                                           | 查活跃 `brain:<owner>` 回合                              |
| brain，managed 配置投递（copilot/pi 等）      | 静态条目，来源同样是 `brain`、`owner`                                                                                                                      | 同上                                                     |
| brain，direct + 已安装真实配置条目            | 静态条目，来源同样是 `brain`、`owner`                                                                                                                      | 同上                                                     |
| worker，ACP 投递                              | 认证来源 `source=worker`、`owner`；会话条目 env 已有 `WEMIND_TASK_ID`（`workerSessionMcpServers(ag, rt, dir, taskId)`），proxy 带 `x-wemind-task-id`       | 校验任务归属 `owner` 后查活跃 `task:<taskId>` 回合       |
| worker，managed / direct 配置投递             | 连接跨多条任务复用，**不能**把 taskId 写进 worker 进程 env（`worker-acp.ts:467` 注释明确说明）；只有 `source=worker`、`owner`，必须由模型传 `from_task_id` | 校验任务归属 `owner` 后查活跃 `task:<from_task_id>` 回合 |
| external（本机其它 MCP 客户端）               | 无回合                                                                                                                                                     | 拒绝：`EXTERNAL_SESSION_UNSUPPORTED`                     |

配置型 worker 的 `from_task_id` 约定与现有 `wemind_task_inject` 完全一致：任务提示首行已有「你的任务编号是 #N」；`wemind_whoami` 的 `from_task_id` 为 null 时也提示从首行读取。daemon 校验任务属于当前 `owner` 且 `task:<id>` 回合处于活跃状态；任务号不存在、不属于当前账号或回合未活跃，分别返回明确错误，不猜测、不兜底到其它回合。

### 6.2 proxy 与 daemon 改动

- `control-mcp/client/hub-proxy.ts` 的 `connectBackend()`：
  - **来源角色修正**：`source` 优先取 `process.env.WEMIND_CONTROL_ROLE`（`brain` / `worker`），没有才用启动参数 `--source`。原因：direct 配置型 worker 的真实配置里可能装的是 brain 角色条目；worker 进程 env 已由 `worker-acp.ts` 注入 `WEMIND_CONTROL_ROLE=worker`，proxy 应把请求来源改为 worker，否则会按 brain 绑定回合、拿到 brain 权限。brain 进程没有该环境变量，行为不变。
  - 保留 `x-wemind-task-id`（取 `WEMIND_TASK_ID`），仅 ACP 投递的 worker 会话条目有它；其余场景不带。
  - 不新增 `x-wemind-user-id`。
  - token 仍用 runtime 文件里的账号级 token，与 `source` 无关，不改变鉴权方式。
- `control-mcp/server/server.ts` 的 `ControlMcpOptions` 增加一个由 daemon 注入的回调（控制 MCP 不 import 回合实现，保持目录边界）：

```ts
attachFile?: (
  ctx: { source: ControlSource; owner: string; fromTaskId?: number; headerTaskId?: number },
  input: unknown,
) => Promise<AttachFileResult>;
```

`tools.ts` 负责注册 schema、把工具调用转给回调；目标解析、校验、暂存都在 daemon 层完成。`deps.owner` 直接作为收件人用户 id 传给回调，不解析用户头。

- 绑定解析规则（`owner` 来自已认证来源，不可由请求头覆盖）：
  1. `source === "external"` → 拒绝 `EXTERNAL_SESSION_UNSUPPORTED`。
  2. `source === "brain"`：若传了 `from_task_id` → 拒绝 `INVALID_ARGUMENT`；查 `defaultActiveTurns.get("brain:" + owner)`，无则 `NO_ACTIVE_TURN`。
  3. `source === "worker"`：确定任务号 `taskId`：
     - 有 `headerTaskId`（ACP 会话）时使用它；若同时传了 `from_task_id` 且不一致 → `INVALID_ARGUMENT`。
     - 没有 `headerTaskId`（配置型 worker）时必须有 `from_task_id`，否则 → `WORKER_IDENTITY_REQUIRED`，错误文案提示从任务提示首行读取编号。
     - 校验任务存在且 `task.userId === owner`（否则 `TASK_NOT_FOUND` / `INVALID_ARGUMENT`），再查 `defaultActiveTurns.get("task:" + taskId)`，无则 `NO_ACTIVE_TURN`。
  4. 把附件暂存到选中的回合 handle 上；工具成功回执里带 `turnId` 便于日志排查。
- 账号隔离：控制 MCP 端口、token、`control-mcp.json` 本来就是按账号运行目录隔离的；绑定只在本 daemon 实例、本 owner 的回合中查找，不跨账号。
- `ActiveTurnRegistry` 不需要新增 owner/startedAt 扫描：绑定只用精确 key（`brain:<owner>` / `task:<id>`）。`TurnHandle` 只需要新增 `stageAttachment` 入口。

### 6.3 回合句柄与暂存

`packages/wechat-daemon/src/daemon/turn/contracts.ts`：

```ts
export type StagedAttachment = {
  sourceKey: string; // 本地 realpath 或 URL，用于去重
  kind: "image" | "file" | "video";
  name: string;
  size: number;
  data: Buffer; // 提交时已读入并校验
};

export type StageAttachmentResult =
  | {
      ok: true;
      alreadyStaged: boolean;
      kind: "image" | "file" | "video";
      name: string;
      size: number;
    }
  | { ok: false; code: string; message: string; hint?: string };

export type TurnHandle = {
  turnId?: number;
  cwd?: string; // 当前回合工作目录，用于解析相对路径
  recordInbound(msg: InboundMessage): void;
  stop(reason?: string): void;
  // 新增：只在该回合活跃期间可调用
  stageAttachment?(item: StagedAttachment): StageAttachmentResult;
};
```

- `TurnSpec` 增加 `cwd?: string`：brain 入口传当前 brain 会话 cwd（`session-cwd`，缺省回退 runtime cwd）；`task-runtime.ts` 传 `task.cwd`，没有则用 `effectiveWorkerCwd(task.cwd)`（worker 实际 cwd）。kernel 把它放进 handle。
- kernel 在 `runTurn()` 内创建 `staged: StagedAttachment[]` 和 `stageAttachment` 闭包，放进注册到 `activeTurns` 的 handle。
- 工具调用先完成全部校验（含敏感名单、大小、类型），再调用 `handle.stageAttachment()`；发送时仍再检查一次额度与窗口状态，防止回合结束期间窗口过期。
- 回合 `finalize` 完成后、异常退出、停止、取消时都不再接受暂存；暂存数组随闭包释放。停止/失败的回合不发送暂存附件，并在发出的文案中提示「已丢弃 N 个暂存的附件，未发送」。单回合暂存总大小上限 500MB（`MAX_STAGED_TOTAL_BYTES`），超过时 `stageAttachment` 返回 `TOO_LARGE`。

---

## 7. 暂存与统一出站

### 7.1 finalize 发送流程

在 `kernel.ts` 的 finalize 阶段：

1. 取 `staged` 快照（保持调用顺序）。
2. 无论 `draftText` 是否存在，只要 `staged` 非空就走统一媒体发送路径：把 `staged` 传给 `sendReplyMedia` 的扩展参数（`delivery.sendReplyMedia` 增加可选 `staged`）；`replyMode !== "reply-media"` 时也把 `staged` 排在 `draftMedia` 前面，走现有发送循环。
3. 发送顺序：**暂存媒体（调用顺序）→ 最终文本**。不再解析最终文本里的图片/附件链接，也不存在链接媒体合并与去重。
4. 去重只在工具提交时按 `sourceKey` 做回合内幂等。
5. 计数与额度：每个实际尝试发送的媒体都按现有逻辑 `budgetOf(to).count += 1` 并受 `canSendMedia` 限制；额度不足记 `reason: "budget"` 的失败项，最终文本附失败说明，和现在一致。
6. 文本为空且没有任何媒体发出时，`status === "ok"` 按失败处理并给失败提示（2026-12-22 起不再发 `（没有内容）`）；有媒体发出且无文本时，不再补发空文本（现有行为）。
7. 聊天记录回执：沿用 `receipts` 与 `DeliveryService` 的落库逻辑；暂存媒体使用现有 `DeliveryReceipt` 结构（`kind: image/file`、`media`、`ok`、`error`）。

`sendReplyMedia` 的签名调整（示意）：

```ts
sendReplyMedia(
  target: DeliveryTarget,
  rawText: string,
  opts?: SendOpts,
  staged?: StagedAttachment[],
): Promise<{ sentText: string; receipts: DeliveryReceipt[]; mediaCount?: number }>;
```

### 7.2 敏感文件与失败说明

- 提交时被敏感名单拦截：记入 `SensitiveAllowStore.rememberPending()` 并返回 `SENSITIVE_FILE`；用户回复「允许敏感文件」时由 fast-lane 补发。沿用同一个窗口与队列，不新增机制。
- 提交时通过、但最终发送时窗口已过期或文件状态变化：发送阶段复检失败，按现有规则处理（敏感则重新记 pending，其它记 `read` 失败说明）。
- 发送失败（图片/文件/视频发送接口返回失败）：和现有 `imageFailureNote` / `attachmentFailureNote` 一样附在最终文本后；工具回执不能预知发送失败，所以工具成功文案只承诺「已接收」，不承诺「已送达」。
- 重复风险：敏感文件在「用户允许 → 补发」后，若模型又重试 `wemind_attach_file`，可能再发一次；提示文案要求模型在收到 `SENSITIVE_FILE` 时先告知用户，不要连续重试，且补发通常发生在用户指令的独立回合里。此边角情况在实施时加日志观察。

### 7.3 与进度消息的关系

`wemind_attach_file` 只挂到回合最终结果，不挂到 `sendProgress` 中间进度消息；进度消息仍只能发文本。这样不会出现「进度消息先发了一半附件、最终答案又发一遍」的重复。

---

## 8. 移除链接通道与兼容性

### 8.1 移除范围

- 提示与文档：brain/worker 首轮提示、控制 MCP 两份 guide、`wemind_help`、接入文档与机制说明里的链接媒体写法全部删除或改为指向 `wemind_attach_file`。
- 出站管线：`kernel.ts` 不再解析最终文本中的图片/附件；`reply-media.ts` 只接收暂存媒体，不再做链接媒体解析与合并去重。
- 解析器模块：`daemon/messaging/attachments.ts`、`image-reply.ts` 中保留 `wemind_attach_file` 复用的路径/类型/大小/敏感校验与 URL 下载函数；删除最终回复里的链接识别入口和裸 URL 识别入口。最终回复中的 Markdown 链接按普通文本处理，不再触发媒体发送。
- 测试：删除/改写依赖链接解析的出站媒体测试；新增「最终文本含 `![](...)` / `[附件](file://...)` 不会发送媒体」的回归测试。

### 8.2 兼容性

- 控制 MCP 协议版本保持 1，新增工具属于向后兼容的 `tools/list` 变化；proxy 每次动态转发工具表，既有 ACP/managed/已安装配置条目无需重装。
- **direct 配置型 Agent** 必须执行一次 `wemind control-mcp install --agent <name>`；该命令只支持有 `realHome` 的配置型 Agent，managed 模式自动写副本，ACP 投递自动注入。
- 旧会话：`hintedSessions` 是进程内 Set，安全更新重启 daemon 后清空，下一次首轮会收到新的 MCP-only 提示；同进程切换 Agent/配置时按提示模式变化补发更新。
- Agent 会话可能缓存 `tools/list`：daemon 安全更新（`rebuild`/`upgrade`）会重启 daemon 及子进程，新会话自然看到新工具；长驻会话如未重启可能看不到工具，提示会告知用户配置/重启。
- 旧版本 daemon 不注册 `wemind_attach_file`，新 CLI proxy 只是转发，因此不会出现不兼容报错；但旧 daemon 下模型看不到工具，需要先更新 daemon。不上调 runtime 文件格式、不改变 `control-mcp.json` 字段。

### 8.3 风险清单

| 风险                                       | 影响                                 | 缓解                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 静态判定说可达但 Agent 没加载工具          | 模型调不到工具，无法回传附件         | 真机验证覆盖各投递方式；提示不可用/工具缺失时让 Agent 告知用户配置 MCP；不静默降级链接                                                                    |
| 远程 URL 下载带来 SSRF/内网访问风险        | daemon 可能被诱导访问本机或内网地址  | 初始 URL 与每一跳重定向都复用 `assertPublicHttpUrl`，拒绝本机/内网地址；只允许 http/https 并限制重定向/超时/大小；不做 URL 白名单，作为残余风险           |
| 远程文件/视频下载体积或耗时不可控          | 大文件占内存、下载超时、文件名不确定 | 远程图片 25MB、文件/视频默认 200MB（`WECHAT_OUTBOUND_URL_MAX_MB`）、单回合总大小 500MB、120 秒超时、最多 3 次重定向；下载进内存并失败即报错；不做重试队列 |
| 相对路径按错 cwd 解析                      | 读到错误文件或文件不存在             | cwd 来自当前回合实际工作目录（brain 会话 cwd / task.cwd 回退 worker cwd）；拿不到 cwd 直接报 `RELATIVE_PATH`；真机验证 brain/task 两种来源                |
| direct 配置型 Agent 默认拿不到工具         | 用户首次使用无法发附件               | 提示里给出 `wemind control-mcp install --agent <name>`；文档与 onboarding 同步；managed 自动                                                              |
| 配置型 worker 没 taskId                    | 不知道挂哪个任务回合                 | 必须传 `from_task_id`；缺失报 `WORKER_IDENTITY_REQUIRED`；校验任务归属与活跃回合；不猜活跃回合                                                            |
| direct 真实配置里 worker 用 brain 角色条目 | 来源错绑 brain 回合/权限偏大         | proxy 优先用进程 env `WEMIND_CONTROL_ROLE=worker` 覆盖 `--source`；测试覆盖 brain/worker 隔离                                                             |
| 旧会话提示仍教链接写法                     | 模型继续写链接，附件发不出           | 重启 daemon 清空 `hintedSessions` 重新注入；同进程模式变化补发更新；提示版本记录                                                                          |
| 模型习惯性写 Markdown 链接                 | 链接按普通文本发出，用户收不到文件   | 提示与 guide 明确禁止；真机验证；后续可考虑在最终文本里检测并提醒（不自动发送）                                                                           |
| 暂存后回合失败/停止/崩溃                   | 附件不发送或丢失                     | 工具结果只承诺已接收；停止/失败丢弃暂存并在回复中提示丢弃数量；崩溃随回合中断，不补发                                                                     |
| 发送阶段敏感窗口过期                       | 提交成功但发送被拦                   | 发送阶段复检，按现有规则记 pending / 失败说明                                                                                                             |
| 能力变化不同步                             | 会话仍用旧提示                       | 记录会话提示模式，变化时补发简短更新                                                                                                                      |
| 工具与旧链接代码并存遗留                   | 链接仍被解析，架构没真正切换         | 阶段 2 删除链接解析入口并加回归测试；验收检查无出站链接解析调用                                                                                           |

---

## 9. 改动文件清单（实施时）

| 文件 / 模块                                                                     | 改动                                                                                                                                                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/wechat-daemon/src/control-mcp/server/tools.ts`                        | 注册 `wemind_attach_file` 工具 schema（含 `from_task_id`），转发给 `deps.attachFile`；external 由 daemon 回调拒绝                                                                    |
| `packages/wechat-daemon/src/control-mcp/server/server.ts`                       | `ControlMcpOptions` / `ControlToolDeps` 增加 `attachFile` 回调并透传                                                                                                                 |
| `packages/wechat-daemon/src/control-mcp/shared/instructions.ts`                 | 两份 guide 增加 `wemind_attach_file` 与 `from_task_id` 说明，删除链接媒体写法                                                                                                        |
| `packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`                    | `source` 优先取 `WEMIND_CONTROL_ROLE` 环境变量；保留 task 头（仅 ACP worker 会话条目有 `WEMIND_TASK_ID`）                                                                            |
| `packages/wechat-daemon/src/daemon/turn/contracts.ts`                           | 新增 `TurnSpec.cwd`、`StagedAttachment` / `StageAttachmentResult`；`TurnHandle.cwd`、`TurnHandle.stageAttachment`；`DeliveryPort.sendReplyMedia` 扩展 staged 参数                    |
| `packages/wechat-daemon/src/daemon/turn/kernel.ts`                              | 创建暂存闭包并放入 handle；finalize 只发送暂存媒体；移除最终文本链接解析；停止/异常清理                                                                                              |
| `packages/wechat-daemon/src/daemon/turn/` 下新文件 `attach-file.ts`             | 目标解析、相对路径解析、URL 下载（图片复用 `resolveImageBytes`，文件/视频简单下载）、校验、敏感 pending、任务绑定到 `ActiveTurnRegistry` handle；对外暴露 `onAttachFile(ctx, input)` |
| `packages/wechat-daemon/src/daemon/turn/reply-media.ts`、`delivery.ts`          | `sendReplyMedia` 只接受 staged；统一发送/失败说明/回执；移除链接媒体参数与合并去重                                                                                                   |
| `packages/wechat-daemon/src/daemon/turn/turn.ts`、`brain-adapter.ts`            | 创建 brain `TurnSpec` 时传入当前 brain 会话 cwd（`session-cwd`，缺省回退 runtime cwd）                                                                                               |
| `packages/wechat-daemon/src/daemon/boot/index.ts`                               | 组装 `onAttachFile` 并注入控制 MCP；传入 `sensitiveAllow` 与活跃回合注册表                                                                                                           |
| `packages/wechat-daemon/src/agents/managed/` 下新文件 `control-availability.ts` | `controlToolsAvailability()` 能力判定                                                                                                                                                |
| `packages/wechat-daemon/src/agents/managed/mcp-brain.ts`、`mcp-worker.ts`       | 核对能力判定需要的投递模式信息（`acpMcpServers` / `mcpDelivery`）；不改用户身份 env 注入                                                                                             |
| `packages/wechat-daemon/src/acp/brain-acp.ts`                                   | 首轮提示改为 MCP-only 两变体；会话模式变化补发更新；提供当前 brain 会话 cwd                                                                                                          |
| `packages/wechat-daemon/src/tasks/worker-acp.ts`                                | 首轮提示按能力判定选变体；保留 ACP 会话条目的 `WEMIND_TASK_ID` 与 `workerSessionMcpServers` 用法                                                                                     |
| `packages/wechat-daemon/src/tasks/task-runtime.ts`                              | 任务 `TurnSpec` 传 `task.cwd`（没有则 `effectiveWorkerCwd(task.cwd)`）；核对任务回执走统一 `DeliveryService`                                                                         |
| `packages/wechat-daemon/src/daemon/messaging/attachments.ts`、`image-reply.ts`  | 保留校验/下载/分类函数；删除最终回复链接解析入口与裸 URL 识别入口；文件/视频 URL 下载用简单实现                                                                                      |
| 文档                                                                            | 更新控制 MCP 文档工具表、接入文档、`docs/README.md`、`llms.txt` 等对应条目状态                                                                                                       |
| 测试                                                                            | 见 §10                                                                                                                                                                               |

---

## 10. 分阶段实施与验收

### 阶段 1：工具 + 暂存 + 绑定 + 任务身份

- 实现 `wemind_attach_file` 工具、校验、暂存、`from_task_id` 绑定、kernel 发送管线支持 staged、proxy 角色覆盖。
- 接入回合 cwd：brain 当前会话 cwd 与 task 的 `task.cwd` / worker cwd 传进 `TurnSpec`，相对路径按回合 cwd 解析。
- 实现远程 URL 下载：图片复用 `resolveImageBytes`；文件/视频做首版简单下载（http/https、重定向/超时/大小限制）。
- 提示暂不切换，旧链接路径暂时保留，便于独立验证工具；此阶段不是最终形态。
- 验收：
  - 单测：参数/schema、绝对/相对路径解析与无 cwd 拒绝、UNC、缺失、目录、超限、敏感、数量上限、去重、暂存清理。
  - 单测：远程 URL 图片/文件/视频下载成功、超时、重定向超限、大小超限、非法协议拒绝；图片复用 25MB 限制。
  - 单测：brain cwd 与 task cwd 传入 `TurnSpec`；相对路径分别按各自 cwd 解析。
  - 单测：brain 按 `owner` 绑定；ACP worker 按 taskId 绑定并校验归属；配置型 worker 缺 `from_task_id` 报错、传错/不属于 owner/非活跃报错；external 拒绝。
  - 单测：proxy 在 worker 进程 env 下把 brain 配置条目来源覆盖为 worker；brain 进程保持 brain。
  - 单测：暂存发送顺序、额度、失败说明、空文本按失败提示、回执记录、敏感 pending。
  - 集成：通过 HTTP MCP 调用 `wemind_attach_file`，验证工具返回、回合结束发送与聊天记录。

### 阶段 2：切换提示 + 删除链接出站路径 + 能力判定

- 实现 `controlToolsAvailability()`，接入 brain / worker 首轮提示（可用/不可用两变体）和模式更新；补 guide 与帮助。
- 删除最终回复链接解析调用与相关旧提示；最终文本中的链接按普通文本处理。
- 验收：
  - 判定表单测覆盖各 Agent、direct/managed、开关关闭、direct 真实配置有/无条目。
  - 提示文案单测：可用变体包含 `wemind_attach_file` 与 `from_task_id` 说明；不可用变体包含安装/切换引导；两变体均无链接媒体写法。
  - 回归测试：最终文本含 Markdown 图片/附件链接不发送媒体；旧 `attachments` / `image-reply` 出站解析入口无调用。
  - 会话提示模式变化补发更新；重启后重新注入。
  - 文档守卫 / 链接检查通过。

### 阶段 3：真机验证与观察

- 真机验证至少覆盖：
  - ACP 投递：`claude-code`、`codex`、`deepseek` 的 brain/worker 各一次图片 + 文件调用。
  - managed 配置投递：`copilot` 或 `pi`（brain/worker）调用一次，确认工具实际加载与任务绑定。
  - direct 配置投递未安装 MCP：确认提示 Agent 告知用户执行 `wemind control-mcp install --agent <name>`，不自动降级链接。
  - direct 配置投递已安装 MCP：brain 用 `wemind_attach_file`；worker 传 `from_task_id`，确认绑定到正确任务且来源为 worker。
  - 敏感文件：提交被拦 → 用户回复「允许敏感文件」→ 补发成功。
  - 失败说明：故意传不存在文件 / 超限文件，确认模型能收到错误并在回复中说明。
  - 相对路径：brain 和 worker 各用相对路径提交一次，确认按当前回合 cwd 解析正确。
  - 远程 URL：图片、文件、视频各用 http(s) URL 提交一次，确认能下载并发送；再试一个超限或超时 URL 确认返回错误。
  - 最终回复写链接：确认只发文本，不发送文件。
- 记录每类 Agent 的实测结果，回填 §2.3 的「假设/待实测」项。
- 更新只能通过安全更新命令验证（`rebuild` / `upgrade` + `update-status`），不手工杀进程。

---

## 11. 已确认的默认项

| #   | 问题                                   | 结论                                    | 说明                                                                                                                                        |
| --- | -------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 发送时机：回合末暂存 vs 调用即发       | **回合末暂存**                          | 保护最后一条文字额度与「媒体在前、文字最后」顺序；工具回执诚实写「已接收」                                                                  |
| 2   | 同回合重复提交同一文件                 | **去重（幂等）**                        | 避免 Agent 超时重试发两份；工具内按 `sourceKey` 去重                                                                                        |
| 3   | 附件路径安全闸门                       | **沿用现有**（任意绝对路径 + 敏感名单） | 与现状一致；若收紧需另立安全决策，届时只有 MCP 一条出口也更容易统一收紧                                                                     |
| 4   | 是否第一版支持相对路径                 | **支持**                                | 给 `TurnSpec` 加 `cwd`：brain 当前会话 cwd，task 用 `task.cwd` 回退 worker cwd；拿不到 cwd 报 `RELATIVE_PATH`                               |
| 5   | 是否第一版支持远程文件/视频            | **支持（简单实现）**                    | 图片复用 `resolveImageBytes`；文件/视频只做 http/https 下载、最多 3 次重定向、120 秒超时、默认 200MB 上限；不做 SSRF 拦截/临时文件/重试队列 |
| 6   | 不可用时是否由 daemon 主动给用户发通知 | **首版由 Agent 提示 + 文档/CLI 引导**   | 不新增系统消息打扰；诊断命令与真机验证覆盖                                                                                                  |
| 7   | 是否需要诊断命令展示能力判定           | **可选，放阶段 3**                      | `wemind agent show` / 状态输出展示「控制 MCP：可用/不可用及原因」及最近调用                                                                 |
| 8   | 最终文本里检测到链接是否提醒用户       | **首版只当普通文本，并记录日志**        | 提示已禁止；真机观察后若模型频繁回退写链接，再考虑追加提醒（不恢复发送）                                                                    |

---

## 12. 容易被忽略的点

1. **「能拿到工具」只能预测投递路径，不能保证 Agent 加载。** `agent-spec.ts:90-96` 写明探针只验证「接受 `mcpServers`」，不代表实际加载。只保留 MCP 后没有链接兜底，所以真机验证和「不可用时明确告知用户配置」必须一起落地。
2. **默认 `direct` + 配置型 Agent 是大多数。** `copilot`、`pi`、`cline`、`gemini`、`kiro`、`opencode`、`qoder` 默认都是 config 投递；`direct` 不改真实配置，不手动 `wemind control-mcp install --agent <name>` 就没有工具。这是只保留 MCP 的明确代价，已确认接受；brain 主动派活等功能本来就依赖控制 MCP。
3. **收件人用户不需要额外注入。** 控制 MCP 鉴权已带 `owner`，它就是 WeMind 的用户 id；配置型 brain 条目虽然静态，也能靠 `owner + brain:<owner>` 绑定，不依赖新增环境变量。
4. **worker 的配置投递拿不到 taskId。** worker 连接跨多条任务复用，`worker-acp.ts` 明确不在进程 env 里写任务编号；只有 ACP 会话条目有 per-session `WEMIND_TASK_ID`。配置型 worker 必须靠 `from_task_id` 显式传任务号，不能靠猜活跃回合；任务模式 `to` 可能与归属用户不同，猜错会发错目标。
5. **direct 配置型 worker 的真实配置可能是 brain 角色条目。** 必须由 proxy 用 worker 进程 env 的 `WEMIND_CONTROL_ROLE=worker` 覆盖来源；否则既会绑到 brain 回合，也会带着 brain 权限调工具。token 是账号级、与 source 无关，覆盖安全。
6. **工具成功 ≠ 已发送。** 工具只能确认已接收并通过校验；真正发送在回合末，可能因敏感窗口过期、文件变化、连发额度不足或网络失败而降级。工具文案和提示都不能让模型以为「已经发到微信」。
7. **模型可能习惯性写链接，也可能旧会话提示还没换。** 最终文本里的链接按普通文本处理，不会发文件；必须靠提示切换、重启后重新注入、模式变化补发更新来避免旧习惯。
8. **首轮提示只注入一次。** `brain-acp.ts` 的 `hintedSessions` 和 worker 首轮提示都按会话只发一次；升级 daemon、换 Agent、安装/卸载 MCP 后旧会话的提示可能过时，需要按模式变化补发更新；重启会清空进程内 Set，下一次首轮重新注入。
9. **Agent 可能缓存工具列表。** 旧会话不重启时可能看不到新增的 `wemind_attach_file`；安全更新重启 daemon 后新会话会拿到；提示告知用户配置/重启。
10. **移除链接后安全边界更单一。** 权限闸门仍是任意绝对路径 + 敏感名单；只有 MCP 一条出口后，未来若想收紧（例如限制在工作目录/白名单目录）只需要改一处，不会再有链接旁路。
11. **工具支持范围有边界。** 音频仍按文件发（不支持语音气泡）；http(s) URL 支持图片/文件/视频，首版只做简单下载（http/https、大小上限、超时、重定向限制，复用 `assertPublicHttpUrl` 拦截本机/内网地址）；进度消息不能带附件；一条微信消息仍不能同时文本和媒体。
12. **对话里已有的显式命令不受影响。** 「允许敏感文件」窗口与待补发队列、连发额度、`mustDeliver` 挂起、聊天记录回执都沿用现有机制；工具只是新增一个提交入口，不改变这些规则。
13. **兼容性比想象的好，但 direct 要安装一次。** 控制 MCP 的 proxy 每次 `tools/list` 都向 daemon 动态拉取，所以新增工具不需要重新执行 `wemind control-mcp install`；已安装条目无需改配置，协议版本无需变化。只有原本没安装的 direct 配置型 Agent 需要安装一次。
14. **相对路径的 cwd 不是 daemon 进程 cwd。** 必须用当前回合实际工作目录：brain 用当前 brain 会话 cwd（`session-cwd` 回退 runtime cwd），task 用 `task.cwd`（没有则 worker 实际 cwd）；拿不到 cwd 时直接报错，不能退回 daemon 进程目录。
15. **远程文件/视频是首版简单下载，有已知残余风险。** 只保证 http/https、重定向/超时/大小限制，并复用 `assertPublicHttpUrl` 拒绝本机/内网地址；不做 URL 白名单，也不落临时文件或重试。下载失败直接返回错误，由模型告知用户；真机验证要覆盖成功和失败场景。

---

## 13. 结论

方案已按确认后的方向收敛为**只保留 MCP 工具**：

- 唯一出站媒体入口：`wemind_control` 的 `wemind_attach_file`；
- 删除最终回复的链接媒体解析与链接提示，拿不到工具的 Agent 由用户配置 WeMind MCP 或更换 Agent；
- 支持本地绝对路径、相对路径（按当前回合 cwd）、`file://` 和 http(s) URL（图片/文件/视频，首版简单下载）；
- 附件暂存到回合末统一发送，复用现有额度、安全、敏感放行与回执语义；
- 收件人由控制 MCP 已认证来源的 `owner` 决定；brain 绑 `brain:<owner>`，worker 绑 `task:<id>`（ACP 会话头或配置型 `from_task_id`），不再猜活跃回合；
- 按「工具 + 暂存 + 绑定 → 切换提示 + 删除链接路径 → 真机验证」三步走。

§11 的决策已全部确认，按此实施。
