# ilink-sandbox

「真机替身」演练台：**不扫码、不碰手机**，也能让真 daemon 跑完整链路（收到消息 → 交给真 Agent → 回复 → 回到「微信」）。

做法是起一个本地假 iLink 服务端，把 daemon 的 `account.json` 指过去；daemon 的代码一行不改。
正常链路和故障注入共用同一套剧本，区别只在剧本里有没有 `fault` —— 两份实现一定会漂移。

服务端行为的依据是真实账号实测记录：[`docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`](../../docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md)。
要改返回码、游标、限流规则，先核对那份记录，别凭印象改。

## 快速开始

```bash
# 正常链路：发一句，等 Agent 回（默认剧本）
node --import tsx tools/ilink-sandbox/src/index.ts

# 故障注入剧本
node --import tsx tools/ilink-sandbox/src/index.ts --script tools/ilink-sandbox/scripts/faults.json

# 换个模拟账号目录重来（各自独立，互不影响）
node --import tsx tools/ilink-sandbox/src/index.ts --data-dir ~/.wemind/sandbox-b --reset

# 看 daemon 与假服务端每一步在干什么
node --import tsx tools/ilink-sandbox/src/index.ts --verbose
```

`--help` 有全部参数。

## 它做的事

1. 准备模拟账号 `<WEMIND_HOME>/sandbox`（默认）：写 `account.json`（假 botToken/botId/owner + 假服务端地址）。第一次创建时从真实账号抄一份 `brain.json`，这样 Agent 用你平时那个；`--brain-from <key>` 可指定抄谁。
2. 起假 iLink 服务端（`127.0.0.1` 随机端口）。
3. `node --import tsx packages/wechat-daemon/src/cli.ts daemon` 起真 daemon，环境变量指向模拟账号目录；等它的第一次长轮询就算就绪。不走 `wemind start`：那个入口会丢掉 `WECHAT_DATA_DIR`，还会自动重启进程，让重启类剧本失真。
4. 按剧本放事件：`send` 注入一条真实形状的入站消息，`fault` 排一个故障，`wait` 等。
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
- `wait`：等毫秒。Agent 回复慢，正常链路剧本要给足。
- `fault`：`invalid-cursor`（`{"ret":-1}`）、`session-timeout`（`{"errcode":-14,…}`）、`http-500`、`send-limit`（`{"ret":-2,…}`）。`times` 不传=一次，传 `-1`=一直生效直到 `clearFaults`。
- `clearFaults`：把还排着的故障全清掉。
- `restart`：杀掉 daemon 再原样拉起（同一个模拟账号目录），等它接上新的一次长轮询才继续。`-14` 会让 daemon 暂停 1 小时（暂停状态只在内存里），要看它恢复只能重启——所以故障剧本里 `-14` 之后通常跟一个 `restart`。
- `emptyPollMs`：空闲长轮询挂起多久才回空结果，实测 18250；调小只影响「没人说话时的空转频率」。
- `settleMs`：剧本跑完再等多久收尾（默认 8000），给最后一条回复留时间。

也可以直接把 JSON 内联给 `--script`（以 `{` 开头即可）。

## 产出在哪

`<模拟账号目录>/runs/<时间戳>/`：

| 文件               | 内容                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `transcript.jsonl` | 时间线：`script` 动作、`inbound`、`outbound`、`rejected`（-2/-14/-1）、`fault`、`daemon` 原始输出。每行带相对启动的 `ms`，看因果关系 |
| `outbound.txt`     | 出站消息原文，按顺序，快速扫一眼                                                                                                     |
| `state.json`       | 收摊时的 daemon 状态快照（游标、`contextTokens`、已见消息）                                                                          |
| `summary.json`     | 剧本名、出站/被拒统计、daemon 退出信息、时间线路径                                                                                   |

演练台**不做断言**，这也不是 `npm test` 的一部分：结果由读时间线的人（或 AI）判断。

## 保真度：对齐了哪些实测行为

| 行为                                                                                | 假服务端                       | 依据 |
| ----------------------------------------------------------------------------------- | ------------------------------ | ---- |
| 空闲长轮询挂起 ~18.25s，空返回无 `ret`/`errcode`，每次都换新游标                    | 是（`emptyPollMs` 可调）       | 实测 |
| 没发出过的游标 → `{"ret":-1}`（无 errmsg/errcode）                                  | 是                             | 实测 |
| 缺/错 Authorization → `{"errcode":-14,"errmsg":"session timeout"}`                  | 是                             | 实测 |
| 认不出的 `context_token`、每回合第 11 条起 → `{"ret":-2,"errmsg":"prepare failed"}` | 是（两者返回一字不差）         | 实测 |
| 旧 `context_token` 仍可用                                                           | 是（只记「发过」不记「最新」） | 实测 |
| 发送上限按回合重置（新入站消息清零）                                                | 是                             | 实测 |
| `sendmessage` 成功返回 `{"message_id":…}`；`getconfig` 带 `typing_ticket`           | 是                             | 实测 |

## 已知不覆盖

- **媒体**：`getuploadurl` 明确回错误（不静默成功），图片/文件/视频的出入站第一期不做。
- **群聊 / 多用户**：默认只有一个 owner；`send` 可带 `from` 换发送者，但没有群语义。
- **真微信侧**：假服务端不连微信，出站消息只落在时间线里，手机上不会真的收到。
- **Agent 本身**：用的是真 Agent、真模型，回复内容与耗时取决于它（也要计费）。
- **MCP / UI 端口**：默认打开（端口随机，不和真账号冲突），这样 Agent 能连上控制 MCP；加 `--no-ports` 关掉后，Agent 回复里会夹一条「MCP servers need attention」，读时间线时别当成 WeMind 的故障。

## 排错

- `找不到可用的 brain.json`：先用 `wemind brain` 给某个真实账号配一个 Agent，或 `--brain-from <账号key>`。
- `daemon 启动后立刻退出`：多半是 Agent 不可用（退出码 78）或账号文件没写好（1）。加 `--verbose`，或直接看 `transcript.jsonl` 里的 `daemon` 行。
- `30s 内没等到 daemon 的第一次 getupdates`：daemon 卡在启动阶段（例如在装 Agent 适配器）。同样先看 `--verbose`。
