# agent 定义字段整理设计（6.4）

> 最后核对：2026-12-01 ｜ 状态：设计稿。结论沿用 2026-11-30 的判断：**暂不做结构性削减**，只补最小示例、字段分组和接口冻结说明。

## 0. 结论

`AgentDefinition` 的约 40 个字段是数据面契约，本机定义和 `apiVersion: 1` 的外部 adapter 都依赖它。删字段、改名、把可选字段挪进嵌套对象，都会破坏已经写好的本机定义或 adapter。

6.4 只做三件事：

1. 在 `docs/接入方案/接入其它-ACP-Agent.md` 的字段说明后加一份「最小定义」示例；
2. 给字段加分组说明（身份/启动、配置目录、MCP、会话、提示与模型、managed 专属、探测元数据）；
3. 明确 adapter 接口冻结：`apiVersion: 1` 的 hook 名称与语义不再增加，新能力先走定义字段或新版本。

不改代码、不加字段、不删字段。

## 1. 为什么不做结构性削减

- 字段虽多，但每个字段都对应一个真实的 agent 差异（`binWin`、`requiresBins`、`mcpFormat`、`realProfile`、`kiroEngine`、`isolateSessions` 等）；
- 嵌套化会让本机 JSON 与 `agent spec` 的示例全部失效；
- 外部 adapter 已按 `apiVersion: 1` 读取定义，改结构等于破坏兼容；
- 目前只有 10 个内置定义、没有第二个外部 adapter，收益不足以承担迁移成本。

## 2. 最小定义

只保留能启动一个 ACP agent 的字段：

```json
{
  "name": "my-agent",
  "bin": "my-agent",
  "args": ["acp"],
  "images": true,
  "restore": "load"
}
```

其余字段按需补；`mcpFormat` / `adapter` / `realProfile` 这类只在有对应差异时出现。

## 3. 字段分组（文档用，不改 JSON 结构）

| 分组            | 字段                                                                                    |
| --------------- | --------------------------------------------------------------------------------------- |
| 身份与启动      | `name`、`bin`、`binWin`、`requiresBins`、`args`、`shell`、`fallbackBinPaths`            |
| 配置目录        | `homeEnvVar`、`realHome`、`configSubdir`、`extraConfigFiles`                            |
| MCP             | `mcpFormat`、`mcpConfigFile`、`catalogFile`、`acpMcpServers`、`mcpDelivery`             |
| 会话            | `restore`、`sessionMode`、`replayOnLoad`、`images`、`firstFrameMs`、`heartbeatMs`       |
| 模型与提示      | `model`、`modelArg`、`realProfile`、`settingsBase`、`settingsDefaults`                  |
| managed 专属    | `inheritDirs`、`inheritFiles`、`env`、`envDefaults`、`credentialFiles`、`identityFiles` |
| 平台/agent 专用 | `kiroEngine`、`isolateSessions`                                                         |
| 代码逃生舱      | `adapter`                                                                               |
| 元数据          | `probe`、`notes`                                                                        |

## 4. adapter 冻结

- `apiVersion: 1` 的 hook 名称、参数、返回值不变；
- 不新增 hook；需要新能力时先评估是否能用定义字段表达；
- 真要加 hook，走 `apiVersion: 2`，并保留 v1 加载路径；
- 文档里明确「adapter 只补数据表达不了的东西」，不接管会话恢复、回合帧、权限应答。

## 5. 验证

- 文档链接通过 `check:links`；
- `agent spec` 输出仍与字段表一致；
- 不需要跑代码测试（本次只改文档）。
