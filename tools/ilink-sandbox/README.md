# ilink-sandbox

「真机替身」演练台：**不扫码、不碰手机**，也能让真 daemon 跑完整链路（收到消息 → 交给真 Agent → 回复 → 回到「微信」）。

做法是起一个本地假 iLink 服务端，把 daemon 的 `account.json` 指过去；daemon 的代码一行不改。
正常链路和故障注入共用同一套剧本，区别只在剧本里有没有 `fault` —— 两份实现一定会漂移。

服务端行为的依据是真实账号实测记录：[`docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`](../../docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md)。
要改返回码、游标、限流规则，先核对那份记录，别凭印象改。

## 快速开始

入口是 `npm run sandbox -- <剧本名>`（`--` 是 npm 分隔参数用的，后面才是本工具的参数）。剧本名可省略 `.json`，也可以给任意路径：

```bash
# 看有哪些预置剧本
npm run sandbox -- list

# 正常链路：发一句，等 Agent 回（默认 basic）
npm run sandbox

# 故障注入（坏游标 → HTTP 500 → 会话过期 → 重启恢复）
npm run sandbox -- faults

# 入站媒体（图片/文件/视频）
npm run sandbox -- media-in

# 出站媒体（让 Agent 发图/发文件）
npm run sandbox -- media-out

# 多轮上下文
npm run sandbox -- multi-turn

# 引用消息（带 ref_msg）
npm run sandbox -- quote

# 长命令不被看门狗误杀（4 分钟静默 bash，声明 timeout=300）
npm run sandbox -- long-tool

# 聊天记录：三轮对话后去聊天库/CLI 里逐条核对
npm run sandbox -- history

# 换个模拟账号目录（各自独立，互不影响；只接受 <WEMIND_HOME>/sandbox*）
npm run sandbox -- --data-dir ~/.wemind/sandbox-b

# 确需放到沙箱区之外：必须显式确认，目录要空或带 .wemind-sandbox.json 标记
npm run sandbox -- --data-dir D:/tmp/sandbox-run --allow-unsafe-data-dir

# 接着上一次的会话继续（默认每次都软重置，会把对话历史清掉）
npm run sandbox -- --keep

# 看 daemon 与假服务端每一步在干什么
npm run sandbox -- --verbose

# 任意路径的剧本、或直接内联 JSON
npm run sandbox -- /path/to/my.json
npm run sandbox -- --script '{"name":"临时","steps":[{"send":"你好"},{"wait":30000}]}'
```

`npm run sandbox -- --help` 有全部参数（等价的裸命令是 `node --import tsx tools/ilink-sandbox/src/index.ts`）。

## 它做的事

1. 准备模拟账号 `<WEMIND_HOME>/sandbox`（默认）：写 `account.json`（假 botToken/botId/owner + 假服务端地址）。第一次创建时从真实账号抄一份 `brain.json`，这样 Agent 用你平时那个；`--brain-from <key>` 可指定抄谁。
   `--data-dir` 只接受 `<WEMIND_HOME>/sandbox*`（默认就是 `<WEMIND_HOME>/sandbox`）；指到真实账号目录、`WEMIND_HOME` 本身、仓库根、家目录或盘符根会被拒绝。确需自定义路径时加 `--allow-unsafe-data-dir`，演练台会在该目录写 `.wemind-sandbox.json` 标记，且拒绝清空「非空又没有标记」的目录。
   每次运行默认 **软重置**：清 `state.json` / `sessions` / `tasks` / `workspace` / `daemon.log`，只留配置（`brain.json`）。想要接着上次的会话（比如验证重启后的记忆）加 `--keep`；要连配置一起删就 `--hard`。
2. 起假 iLink 服务端（`127.0.0.1` 随机端口）。假 CDN 就挂在同一个服务上（`/cdn/upload`、`/cdn/download`），daemon 用 `WECHAT_CDN_BASE_URL` 指过去，收发媒体都不碰真 CDN。
3. `node --import tsx packages/wechat-daemon/src/cli.ts daemon` 起真 daemon，环境变量指向模拟账号目录；等它的第一次长轮询就算就绪。不走 `wemind start`：那个入口会丢掉 `WECHAT_DATA_DIR`，还会自动重启进程，让重启类剧本失真。
4. 按剧本放事件：`send` 注入一条真实形状的入站消息，`sendMedia` 注入一条带媒体的消息，`fault` 排一个故障，`wait` 等。
5. 收摊：杀掉 daemon 进程树、关服务端，把状态快照与出站原文存进本次运行目录。

模拟账号**不写进** `accounts.json`，也不会影响真账号。

## 剧本格式

JSON，`steps` 按顺序执行：

```json
{
  "name": "剧本名（只用于报告）",
  "emptyPollMs": 18250,
  "settleMs": 3000,
  "steps": [
    { "send": "你好" },
    { "sendMedia": { "kind": "image", "text": "这张图里有什么？" } },
    { "wait": 30000 },
    { "fault": "invalid-cursor" },
    { "fault": "session-timeout", "times": 3 },
    { "clearFaults": true },
    { "restart": true },
    { "note": "这行只写进时间线" }
  ]
}
```

- `send`：注入一条文本入站消息（字段与真实抓包逐项对齐），同时换一个新 `context_token`、把该用户本回合发送计数清零。
- `sendMedia`：注入一条带媒体的入站消息。`kind` 取 `image` / `file` / `video` / `voice`，不给 `file` 就用内置夹具（1×1 PNG、一段文本、假 mp4、假 silk）；`file` 给绝对路径则读真文件；`text` 是同时带的一句正文。报文形状按真实抓包造（见下文“媒体”）。
- `quote`：`send` / `sendMedia` 都可带，形状 `{ "title": "…", "text": "…", "svrId": "…" }`，会造出一个挂在 item 上的 `ref_msg`；`text` 会给成一条被引用的文本消息，`svrId` 只给 id（daemon 会回「引用消息内容未缓存」）。
- `wait`：等毫秒。Agent 回复慢，正常链路剧本要给足。
- `fault`：`invalid-cursor`（`{"ret":-1}`）、`session-timeout`（`{"errcode":-14,…}`）、`http-500`、`send-limit`（`{"ret":-2,…}`）。`times` 不传=一次，传 `-1`=一直生效直到 `clearFaults`。
- `clearFaults`：把还排着的故障全清掉。
- `restart`：杀掉 daemon 再原样拉起（同一个模拟账号目录），等它接上新的一次长轮询才继续。`-14` 会让 daemon 暂停 1 小时（暂停状态只在内存里），要看它恢复只能重启——所以故障剧本里 `-14` 之后通常跟一个 `restart`。
- `emptyPollMs`：空闲长轮询挂起多久才回空结果，实测 18250；调小只影响「没人说话时的空转频率」。
- `settleMs`：剧本跑完再等多久收尾（默认 8000），给最后一条回复留时间。

也可以直接把 JSON 内联给 `--script`（以 `{` 开头即可）。

## 加新剧本 / 加新故障

### 只用现有步骤：写 JSON 就行，不改代码

1. 在 `tools/ilink-sandbox/scripts/` 下新建 `<名字>.json`：顶层是对象，`steps` 是数组（字段见上一节）。
2. `npm run sandbox -- list` 能看到它，连同剧本里写的 `name`。
3. 跑：`npm run sandbox -- <名字>`。剧本也可以放任意路径，或者内联 JSON（以 `{` 开头，用 `--script`）。
4. 读 `<模拟账号目录>/runs/<时间戳>/transcript.jsonl` 与 `outbound.txt` 判断结果——这里不做断言。

校验失败会直接指出「第几步」，不用跑到一半才发现。写新剧本时的几条经验：

- 正常链路要给足 `wait`：Agent 冷启动 + 思考 + 工具往返，20～60s 很常见。
- 剧本里让 `.json` 打到 `-14` 之后要跟 `{"restart": true}`：daemon 的 1 小时暂停只在内存里，只有重启能恢复。
- 媒体/引用的报文形状别凭印象改，先对 `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`；新行为要真机实测后再落成记录。

### 要加新步骤类型：三处代码 + 一处文档

1. `src/script.ts` 的 `ScriptStep` 联合加一项。
2. 同文件 `normalizeStep()` 加校验分支（错误消息要带「第 N 步」）。
3. `src/runner.ts` 的步骤分发（`if ("xxx" in step)`）加执行分支；需要的话补一条 `transcript.write(...)` 事件。
4. 在本文「剧本格式」节补一条说明。

### 要加新故障：四处代码 + 一处文档

1. `src/server.ts` 的 `FaultKind` 加值。
2. `src/script.ts` 的 `FAULT_KINDS` 加同一个值（剧本加载时用它校验）。
3. `src/server.ts` 的 `takeFault()` 与对应 handler（`getupdates` / `sendmessage` / `getconfig` / `getuploadurl`）加返回分支。
4. 在本文「保真度」表补一行；没真机实测过的标「未经真机抓包」，「已知不覆盖」同步。

### 自检

- `npm run typecheck`（`tools/` 在检查范围内）、`npm run lint`、`npm run format:check`。
- `npm run sandbox -- <新剧本>` 能跑通，transcript 里有预期的 `script` / `inbound` / `outbound` 事件。
- 动了报文形状：对照实测记录，必要时先补实测再改。

演练台不进 `npm test`、不进 CI：它不是测试，是演练台。

## 产出在哪

`<模拟账号目录>/runs/<时间戳>/`：

| 文件               | 内容                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transcript.jsonl` | 时间线：`script` 动作、`inbound`、`media-in`、`outbound`、`rejected`（-2/-14/-1）、`media-out`（密文/明文字节 + sha256 + `decryptOk`）、`cdn-download`、`cdn-upload-request`、`cdn-upload`、`fault`、`daemon` 原始输出。每行带相对启动的 `ms`，看因果关系 |
| `outbound.txt`     | 出站消息原文，按顺序，快速扫一眼                                                                                                                                                                                                                          |
| `state.json`       | 收摊时的 daemon 状态快照（游标、`contextTokens`、已见消息）                                                                                                                                                                                               |
| `summary.json`     | 剧本名、出站/被拒统计、daemon 退出信息、时间线路径                                                                                                                                                                                                        |

演练台**不做断言**，这也不是 `npm test` 的一部分：结果由读时间线的人（或 AI）判断。

跑的时候会往 stdout 打进度（每步做什么、长等待每 30s 一行心跳）。**别把输出全部重定向掉**：外层 worker 的看门狗（`packages/wechat-daemon/src/tasks/worker-acp.ts` 的 `PROMPT_IDLE_MS`，默认 180s）看不到任何输出就会把这一轮当卡死杀掉，长剧本跑到一半就没了。后台跑也把日志留着、定期 `tail`。

同理，**让 Agent 跑长命令时别让它把输出重定向进文件**：命令自己声明 `timeout` 后，daemon 的空闲预算会按声明值放宽（`timeout + 30s`），但外层看门狗只看「有没有输出」，静默超过 180s 一样会被杀。用 `| tee` 或每 15s 打一行，两边都安全。

## 媒体

入站媒体按真机抓包造（报文形状与实测逐项一致）：

- 图片：`item.type=2`、`image_item{aeskey(32 hex), media{encrypt_query_param, aes_key, full_url}, mid_size, hd_size, thumb_size, thumb_height, thumb_width}`，`mid_size`/`hd_size` 填**明文**字节数。
- 文件：`item.type=4`、`file_item{file_name, len(字符串), md5, media{…}}`，`len` 也是明文。
- 视频：`item.type=5`、`video_item{video_size(密文字节数), play_length, thumb_media, thumb_size}`。
- CDN 是同一个假服务端的 `/cdn/upload`、`/cdn/download`；图片/文件/视频都用 AES-128-ECB，跟真机一致（密文比明文多一段 PKCS7 补齐，所以字节数不等于 `len`）。

出站媒体靠 Agent 自己触发，剧本里写自然语言就行：

- 图片：让 Agent 回一行 `![](绝对路径)`（markdown 图片），daemon 会下载/读取后上传成图片消息。
- 附件：必须是显式语法 `[文件](file:///绝对路径)`（`[附件]`/`[视频]` 同理）；**裸路径、普通 markdown 链接都不算**。
- 附件不能放在模拟账号目录里（含 `workspace/brain`）：daemon 会把数据目录当敏感区拦掉。让 Agent 写到系统临时目录。
- 图片能不能被 Agent“看到”取决于大脑模型：`pi` 默认模型是纯文本的，会回答“没收到图”；要验视觉链路先把 brain 换成支持图片的模型。daemon 这一侧仍会完整解密并以 base64 发出（`media-out` 事件 + 日志里有记录）。

## 保真度：对齐了哪些实测行为

| 行为                                                                                | 假服务端                                             | 依据                                   |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------- |
| 空闲长轮询挂起 ~18.25s，空返回无 `ret`/`errcode`，每次都换新游标                    | 是（`emptyPollMs` 可调）                             | 实测                                   |
| 没发出过的游标 → `{"ret":-1}`（无 errmsg/errcode）                                  | 是                                                   | 实测                                   |
| 缺/错 Authorization → `{"errcode":-14,"errmsg":"session timeout"}`                  | 是                                                   | 实测                                   |
| 认不出的 `context_token`、每回合第 11 条起 → `{"ret":-2,"errmsg":"prepare failed"}` | 是（两者返回一字不差）                               | 实测                                   |
| 旧 `context_token` 仍可用                                                           | 是（只记「发过」不记「最新」）                       | 实测                                   |
| 发送上限按回合重置（新入站消息清零）                                                | 是                                                   | 实测                                   |
| 入站媒体（图片/文件/视频）：本地假 CDN、AES-128-ECB、`mid_size`/`len` 填明文        | 是                                                   | 真机抓包                               |
| 出站媒体：`getuploadurl` → `POST /upload` → 拿 `x-encrypted-param` 拼 `media`       | 是（上传后解密校验明文，不合规就 `decryptOk:false`） | 代码 + 真机抓包                        |
| 引用消息 `ref_msg{title, message_item}`                                             | 是（`sendMedia`/`send` 可带 `quote`）                | 按 `types.ts` 与单测，**未经真机抓包** |

## 已知不覆盖

- **媒体**：假 CDN 只实现 daemon 用到的上传/下载两个端点，不模拟真 CDN 的限流与签名过期；语音夹具是假 silk（只验链路，不解出真音频）。
- **群聊 / 多用户**：默认只有一个 owner；`send` 可带 `from` 换发送者，但没有群语义。
- **真微信侧**：假服务端不连微信，出站消息只落在时间线里，手机上不会真的收到。
- **Agent 本身**：用的是真 Agent、真模型，回复内容与耗时取决于它（也要计费）。
- **会话隔离**：软重置会清 `<dataDir>` 里 daemon 自己的会话指针（`brain-sessions.json`、`session-registry.json`、`session-cwd.json`），daemon 之后走 `session/new`，本轮不会接上一次的对话。Agent 侧按 cwd 存的会话文件不删（那是它自己的目录，演练台不越界去动）。
- **MCP / UI 端口**：默认打开（端口随机，不和真账号冲突），这样 Agent 能连上控制 MCP；加 `--no-ports` 关掉后，Agent 回复里会夹一条「MCP servers need attention」，读时间线时别当成 WeMind 的故障。

## 排错

- `找不到可用的 brain.json`：先用 `wemind brain` 给某个真实账号配一个 Agent，或 `--brain-from <账号key>`。
- `daemon 启动后立刻退出`：多半是 Agent 不可用（退出码 78）或账号文件没写好（1）。加 `--verbose`，或直接看 `transcript.jsonl` 里的 `daemon` 行。
- `30s 内没等到 daemon 的第一次 getupdates`：daemon 卡在启动阶段（例如在装 Agent 适配器）。同样先看 `--verbose`。
- `Agent 说没收到图片`：先看时间线有没有 `cdn-download` + `media-in`（有就说明 daemon 收到了）；再看 brain 模型是否支持图片（`~/.pi/agent/settings.json` 的 `defaultModel`）。
- `出站图片/附件没发出去`：图片要 `![](路径)`，附件要 `[文件](file:///路径)`；路径在模拟账号目录里的会被拦，看 daemon 日志里的 `rejected …` 原因。
- `回复里夹 “MCP servers need attention”`：`--no-ports` 关掉控制 MCP 后会有；验正常链路不要加这个参数。
