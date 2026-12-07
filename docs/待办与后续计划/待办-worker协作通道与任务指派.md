# 待办：worker / brain 的任务指派与消息通道

> **状态**：Phase 1 已实现（2026-12-07）｜ **适用范围**：控制 MCP、任务系统、CLI、worker 控制 MCP 注入
> **已拍板**：daemon 是唯一任务创建者；worker 之间平级；worker 只读 + 给已有任务发消息，不派发、不结束；不做 worker 直连；低延迟优先 MCP，其次 JSON CLI 直连 daemon HTTP。

---

## 1. 已完成

- [x] 控制 MCP 增加 `worker` 角色：隐藏 `wemind_task_dispatch` / `wemind_task_stop`，保留 list/status/inject/help。
- [x] worker 的 ACP 会话和 managed 配置副本注入 `wemind_control`；`WEMIND_CONTROL_WORKER=0` 可关闭。
- [x] worker 注入条目被强制改成 `--source worker`；`WEMIND_CONTROL_ROLE` 优先于存量 `--source`，避免继承 brain 权限。
- [x] 新增 daemon 任务 API `POST /api/tasks`，提供 list/show/reply/dispatch/stop；worker 的 dispatch/stop 返回 `task_forbidden`。
- [x] 新增稳定 JSON CLI：`task-list`、`task-show`、`task-reply`、`task`、`task-stop` 的 `--json` 模式。
- [x] JSON 契约：`schemaVersion: 1`、`{ok,data|error,meta}`、退出码 `0/1/2/3/4`、可选 `--request-id`、`--expects-reply`。
- [x] 新增 `task-show <id>`；`task-status` 保留为账号级/旧状态兜底。
- [x] worker 消息带 `fromTaskId`、`messageId`、`expectsReply`；目标任务收到来源头，worker 消息不再额外给用户推“已记下”。
- [x] 不建立父子任务树；worker 不派发新任务，所有任务创建仍由 daemon 处理。
- [x] 测试覆盖：worker 角色工具过滤、任务 API 权限/幂等、JSON 参数错误、managed 副本替换 brain 控制条目、注入回执。
- [x] 文档同步：用户手册、repowiki、接入文档、CHANGELOG、命令参考与环境变量表已更新；`task-inbox/` 只保留旧 CLI/人类命令兼容。

详细设计见 [worker 协作通道与任务指派设计](../设计文档/worker协作通道与任务指派设计.md)。

## 2. 后续可做

- [ ] **真实 worker 手工验收**：找一个没有控制 MCP 的 worker，确认它能从首轮 prompt 学会 `task-list --json`、`task-show --json`、`task-reply --from ... --json`，并完成一次互发消息。
- [ ] **daemon 重启后的幂等**：当前 `requestId` 缓存只在内存；如果 Agent 在 daemon 重启后重试，可能重复投递。需要持久化或把 `requestId` 写进任务记录。
- [ ] **`expectsReply` 的超时/事件订阅**：当前只是提示，不保证对方回复；后续可在 daemon 内做 `task-await` 或事件订阅，仍然不开放 worker 直连。
- [ ] **per-role token / HTTP 条目降权**：`direct` Agent 如果自己配置了 HTTP 版 `wemind_control`，WeMind 不改用户配置；worker 进程的 `WEMIND_CONTROL_ROLE` 只能约束 stdio proxy。需要更强隔离时再做。
- [ ] **队列/发送限流**：错误码 `queue_full` / `pool_full` 已预留；v1 沿用现有任务队列和 worker 池限制，没有新增独立发送限流。

## 3. 相关文档

- [worker 协作通道与任务指派设计](../设计文档/worker协作通道与任务指派设计.md)
- [控制 MCP：本地控制面设计与实现](../设计文档/控制MCP-本地控制面设计与实现.md)
- [brain 通过控制 MCP 主动派活设计与实现](../设计文档/brain-控制MCP-主动派活设计与实现.md)
- [远程任务（Worker）human-in-the-loop 设计与实现](<../设计文档/远程任务（Worker）human-in-the-loop 设计与实现.md>)
- [07 远程任务 Worker](../repowiki/07-远程任务-Worker.md)
