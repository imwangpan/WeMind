# @wemind/wechat-ilink-core

> 微信 **iLink / ClawBot** Bot 协议的 TypeScript 内核——HTTP 客户端、协议类型、消息 ID、会话守卫、账号/状态持久化、CDN 媒体加解密、错误码。**不含 MCP / daemon 业务逻辑**。

[WeMind](https://github.com/imwangpan/WeMind) monorepo 的内核包；`@wemind/wechat-mcp` 与 `@wemind/cli` 都依赖它，它不依赖任何上层。要求 **Node.js >= 24.11**。

## 本包不发布到 npm

`private: true`，`npm view` 会 404。两个发布包用 tsdown 把它**内联**进各自的单文件产物，所以用户只需要装 `@wemind/wechat-mcp` 或 `@wemind/cli`。

它同时是 **JIT 源码包（source-first）**：`main` / `types` / `exports` 指向 `src/index.ts`，没有构建脚本和 `dist/`。workspace 内的 tsc / Vitest / tsdown / tsx 直接读源码；clone 后 `npm test` / `npm run typecheck` 不需要先构建它。想用这套内核请 clone 仓库：

```bash
git clone https://github.com/imwangpan/WeMind.git
cd WeMind && npm install && npm run build   # 只打 daemon/mcp 两个发布包
```

## 能力

| 模块                   | 提供                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `api/client`           | `getUpdates`、`sendMessage`、`getConfig`、`sendTyping`、`notifyStart` / `notifyStop`、二维码获取与轮询                     |
| `api/types`            | 协议类型（照抄 proto，字段附官方含义与实测注释），含工具进度 item 与 `ref_msg`                                             |
| `api/message-id`       | uint64 消息 ID：`parseJsonWithLosslessIds`、`compareMessageIds`、`maxMessageId`、`normalizeMessageId`、`rememberMessageId` |
| `api/error-codes`      | `ILinkError`、`classifyILinkCode`、`describeILinkCode`                                                                     |
| `api/session-guard`    | `-14` 会话过期后的进程内冷却（1 小时内直接报过期，fail-closed）                                                            |
| `api/transport-errors` | 网络错误分类与可重试判断（timeout / dns / tls / connection / http / network / unknown）                                    |
| `messaging/send-item`  | 每次 `sendmessage` 只发一个结构化 item（工具进度 11/12 等）                                                                |
| `store/account`        | `account.json` / `state.json` / `qr_login.json` 原子写、数据目录解析；`lastMessageId` 为字符串，`seenMessageIds` 为去重环  |
| `store/accounts`       | 多账号注册表（`~/.wemind/accounts.json`）                                                                                  |
| `store/allow-from`     | 发件人授权清单（allowFrom）                                                                                                |
| `cdn/image`            | CDN 媒体 AES-128-ECB 加解密：`downloadImage`、`sendImage`、`sendFile`                                                      |
| `cdn/media`            | 通用入站媒体下载：`downloadMediaBuffer`，默认单文件上限 100MB（`WECHAT_INBOUND_MEDIA_MAX_MB`）                             |
| `qr`                   | 二维码渲染：`qrPng`、`qrTerminal`                                                                                          |
| `logging`              | `createLogger`、`print`，统一日志与 CLI 输出格式                                                                           |
| `stack-map`            | `describeError`，把发布产物的堆栈映射回 `src/*.ts`                                                                         |

## 用法

```ts
import {
  fetchQRCode,
  pollQRStatus,
  getUpdates,
  sendMessage,
  loadAccount,
} from "@wemind/wechat-ilink-core";

// 1) 扫码登录：fetchQRCode → 展示二维码 → pollQRStatus 到 confirmed，拿 bot_token
// 2) 长轮询收消息（超时返回空，重轮询即可）
const resp = await getUpdates({ baseUrl, token, updatesBuf: state.updatesBuf });
// 3) 回复：必须带收到该用户消息时的 context_token
await sendMessage({
  baseUrl,
  token,
  body: { msg: { to_user_id, item_list: [/* … */], context_token } },
});
```

## 协议要点

- 公共头：`iLink-App-Id` / `iLink-App-ClientVersion`（uint32 编码 `major<<16|minor<<8|patch`）/ `Authorization: Bearer <token>`。
- `context_token`：按（账号, 用户）缓存重用，没有时间 TTL，但随时可能被服务端判失效——典型是进程重启后沿用旧 token（发送得 `ret=-2`），要等该用户下一条消息拿到新 token；回复必须携带当前值。
- 媒体走 CDN + AES-128-ECB；入站图片另有 20MB 上限；登录 `get_bot_qrcode` 必须用 **POST**。
- 细节见 `src/api/types.ts` 注释，协议对照官方 [Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)（MIT）。

## License

MIT
