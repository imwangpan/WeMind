# 安全更新（rebuild / upgrade）设计

> **最后核对**：2026-12-16
>
> **状态**：已实施。
>
> **实现**：`packages/wechat-daemon/src/cli/apply-plan.ts`、`packages/wechat-daemon/src/cli/apply-scheduler.ts`、`packages/wechat-daemon/src/cli/apply-orchestrator.ts`、`packages/wechat-daemon/src/cli/subcommands/rebuild.ts`、`packages/wechat-daemon/src/cli/subcommands/upgrade.ts`、`packages/wechat-daemon/src/shared/apply-notice.ts`、`scripts/ensure-safe-output.mjs`。
>
> **用户文档**：[命令参考](../使用指南/命令参考.md)、[14 常驻与运维](../功能手册/14-常驻与运维.md)。

## 1. 要解决的问题

WeMind 通常跑在用户电脑上，用户通过微信指挥本机 Agent 改代码，然后让 Agent 重新构建并重启 WeMind。没有这套机制时有三类高发故障：

1. **在会话里直接停服务会误杀自己**：Agent 本身跑在 WeMind 管理的进程树里，直接 `kill`/`taskkill`/`restart` 可能连当前 CLI、ACP Agent 和当前回复一起终止，用户只看到连接中断。
2. **边运行边覆盖 `dist`**：`npm run build` 直接写正在被进程加载的 `dist`。Windows 上会因文件占用失败，或出现一部分包是新代码、一部分是旧代码的混合状态；替换到一半崩溃时还可能丢旧文件。
3. **把更新交给外部命令时环境不可靠**：系统计划任务、`systemd-run` 或后台进程与当前 shell 的环境变量、`execArgv`、npm 全局目录、工作目录不一致；服务停掉后安装/启动失败，或者 `--delay`、`--runner` 等参数在调度层丢失，导致服务起不来。

目标不是把重启做得“更快”，而是保证：

- 发起更新的命令本身不停止任何服务，发起进程被杀也不影响已排期的更新。
- 构建期间不修改正在运行的 `dist`；替换是短窗口、可分步回滚的。
- 任意阶段失败或进程中途死亡，都不会留下“服务停了但没人拉起”或“新旧文件混着跑”的状态。
- 源码运行（`wemind rebuild`）和 npm 全局安装（`wemind upgrade`）都走同一套状态、锁、校验和通知机制。

非目标：

- 不负责账号数据、配置格式、数据库或外部依赖的迁移与回滚。
- 不自动升级正在运行中的 Agent 进程；Agent 随服务重启后重新加载。
- `upgrade` 不替代 npm 的网络与权限要求；它只保证安装前后服务和 CLI 版本可验证、可回退。

## 2. 模块边界

| 文件                             | 职责                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `cli/apply-plan.ts`              | 更新计划、状态类型与持久化；`apply` 目录清理；`apply.lock` 与 runner 认领的原子创建、陈旧判断和迁移锁                                    |
| `cli/apply-scheduler.ts`         | 把一次更新交给脱离当前进程树的独立执行器：生成 `run.mjs` + `run.json`，按平台调用 Windows 计划任务、Linux `systemd-run` 或 detached 进程 |
| `cli/apply-orchestrator.ts`      | `_apply <id>` 的内部编排：等待、停服、交换/安装、启动校验、按阶段回滚、未知阶段恢复、写微信通知                                          |
| `cli/subcommands/rebuild.ts`     | `wemind rebuild`：找源码仓库、隔离构建、预检、生成计划并排期；构建失败不碰线上文件                                                       |
| `cli/subcommands/upgrade.ts`     | `wemind upgrade`：查找 CLI/TUI 当前版本、生成 npm 计划并排期                                                                             |
| `shared/apply-notice.ts`         | 每账号的 `apply-notice.json`：写入、原子认领、失败重试计数                                                                               |
| `scripts/ensure-safe-output.mjs` | 构建期守卫：发现服务在跑时拒绝直接写 `dist`（允许 `WEMIND_TSDOWN_OUT_DIR` 隔离输出）                                                     |
| `cli/manage.ts`                  | `start`/`restart` 在有效更新锁存在时拒绝执行，避免与更新并发                                                                             |

状态与计划都在 `<WEMIND_ROOT>/apply/<id>/` 下：

```text
<WEMIND_ROOT>/
  apply.lock                更新全局互斥锁（JSON：id / pid / kind / createdAt）
  apply/
    <id>/
      plan.json             不可变执行计划（构建产物路径、run 参数、npm 版本等）
      status.json           当前状态、错误列表、已有进度（stopped / started 等）
      apply.log             编排日志
      runner.lock           编排进程认领，防止同一计划被执行两次
      run.mjs / run.json    独立执行器与完整执行环境
      run.cmd               Windows 计划任务入口
```

`apply/` 下只保留最近 7 天的目录；清理时会保留当前计划，避免正在排期的文件被删。

## 3. 总体流程

```text
用户命令（wemind rebuild / upgrade）
   │
   ├─ rebuild：隔离构建到 .dist.next（不写线上 dist）
   ├─ 生成 plan.json，持锁登记状态
   └─ scheduleApply：交给脱离当前进程树的执行器
            │
            ▼
      run.mjs（独立进程）
            │  读取 run.json（0600，完整 env + WEMIND_HOME）
            ▼
      _apply <id>（apply-orchestrator）
            ├─ 认领 runner.lock
            ├─ 等 delaySec
            ├─ 再次检查未完成任务（排除执行者自身；除非 --force）
            ├─ 停正在运行的账号，逐步记录 stopped
            ├─ rebuild：交换 dist；upgrade：npm install 新版本
            ├─ 启动并校验（pid / 控制桥 / UI health / 版本）
            ├─ 成功：写 status=success，通知微信
            └─ 失败或信号中断：按阶段回滚，重新拉起旧服务，写 status=failed
```

### 3.1 隔离构建

`wemind rebuild` 在源码仓库内找到需要发布构建的两个包（`wechat-daemon`、`wechat-mcp`；`wechat-ilink-core` 是 JIT 源码包、无独立 dist，构建时内联），先把上次残留的 `.dist.next` 清掉，再以 `WEMIND_TSDOWN_OUT_DIR=.dist.next` 跑 `scripts/build.mjs`。构建完成后检查入口文件存在，把 `.dist.next` 记录到 `plan.packages`，之后才排期替换。

因此：

- 构建失败、构建产出缺失、排期失败，只把本次状态标为 `failed` 并释放锁；正在运行的服务和 `dist` 完全没动。
- 直接执行 `npm run build` 也会经过 `ensure-safe-output.mjs`：检测到服务运行时拒绝覆盖线上 `dist`，提示改用 `wemind rebuild`。

### 3.2 独立调度与环境传递

延迟执行不能依赖发起命令的 shell 还活着，也不能靠外部调度器替我们保留环境。`scheduleApply` 先写 `run.json`（权限 `0600`），里面固定：

- `id` / `kind` / `root` / `cwd`（子进程工作目录；`rebuild` 固定为源码仓库根，保证 `--import tsx` 能解析仓库依赖）
- `nodePath` / `cliPath` / `execArgv`（沿用发起命令的 Node 与加载参数）
- 筛选后的运行环境（PATH、代理、`WEMIND_*` / `WECHAT_*` / `ILINK_*` 等）和 `WEMIND_HOME=root`，不落入无关的密钥变量

然后写通用 `run.mjs`：读取 `run.json` 后立刻删除它，`spawn(nodePath, [...execArgv, cliPath, "_apply", id])`，子进程退出码异常或启动报错时写 `failed` 并清锁。`run.mjs` 不依赖发起进程存活。

触发方式按平台选择：

| 平台           | 执行方式                                                | 说明                                                                |
| -------------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| Windows        | `schtasks /create` 一次性任务 → `/run` → 尝试 `/delete` | `run.cmd` 只负责切到 root 并执行 `node run.mjs`；已启动实例继续运行 |
| Linux          | `systemd-run --user --unit=... -- node run.mjs`         | `--` 明确分隔 systemd 参数与命令；失败时回退到 detached 进程        |
| macOS 等 POSIX | `spawn(..., { detached: true })` + `unref`              | 脱离当前进程组                                                      |

延迟秒数由编排器自己等待，而不是依赖系统调度器的“延迟启动”，避免休眠、调度精度和调度器差异影响。

### 3.3 版本校验

启动或安装后不能只看“进程还活着”：

- `waitDaemonReady` 要求 `daemon.pid` 可读且进程存活、控制桥文件里的 pid 与它一致；未禁用 UI 时检查 UI health 返回同一个 pid；并要求连续稳定一段时间（默认约 2 秒，超时 30 秒）。
- `upgrade` 启动时把期望 CLI 版本传下去；`verifyCli` 同时校验 `--version` 输出包含新安装版本，避免“npm 命令成功但实际仍是旧版本”。
- `rebuild` 启动的也是刚交换后的 `dist`，通过同一套就绪校验。

## 4. 状态机与数据写入

`ApplyState`：

```text
building → scheduled → waiting → stopping → swapping → starting → success
                                      └────────→ installing → starting → success
任意阶段失败 → failed
```

- `building`：只在 `wemind rebuild` 的隔离构建阶段出现。
- `scheduled`：计划已生成、`scheduleApply` 尚未交接或刚交接。
- `waiting`：编排器已启动，正在等待 `delaySec`。
- `stopping`：按账号停服务，`details.stopped` 每停一个就更新。
- `swapping`：仅 rebuild，交换 `dist`。
- `installing`：仅 upgrade，执行 npm 安装。
- `starting`：启动并校验，`details.started` 随尝试逐个更新。
- `success` / `failed`：终态，带 `finishedAt`、`message`、`errors`；回滚被破坏时 `rolledBack=false`。

`plan.json` 创建后只读；`status.json` 每次状态变化都用“临时文件 + rename”原子替换，避免读者看到半截 JSON。

## 5. 互斥、陈旧锁与重复执行

更新不能靠“查到没有就做”两步操作，否则两个命令或崩溃后的重试会同时停服、换文件。设计了三层保护：

1. **全局 `apply.lock`**：`acquireApplyLock` 用 `open(..., "wx")` 原子创建；`rebuild`、`upgrade` 在停服前持有它。清理陈旧锁并重新创建时用短暂的 `apply.lock.guard` 串行化，避免两个进程互相删掉对方新建的锁。
2. **计划级 `runner.lock`**：`tryClaimRunner` 保证同一个 `<id>` 只允许一个 `_apply` 编排器运行。系统调度器重试、用户手动执行 `_apply`、或调度器重复触发时，后来的进程直接退出，不会再次停服。
3. **业务入口保护**：`start`/`restart` 发现有效更新锁会拒绝执行并提示等待；`rebuild`/`upgrade` 发现另一个有效更新锁也会拒绝并提示 `wemind update-status`。

陈旧锁判断同时看 pid 与状态，避免 PID 被系统复用后永久锁死：

- 持锁 PID 存活且状态仍在进行：短计划窗口（无状态或 `scheduled`/`waiting`/`building`）最多等 2 分钟；超过 3 小时仍未更新视为异常。
- 持锁 PID 已死：如果状态是 `scheduled`/`waiting`/`building`，等 2 分钟的正常交接窗口；如果已经进入 `stopping`/`swapping`/`installing`/`starting` 等破坏性阶段，锁不会自动过期，必须由恢复流程处理后再释放，防止另一更新在“服务已停、文件换了一半”时闯进来。
- 锁对应的状态已是 `success`/`failed` 或没有账号改动时，下一次更新会直接清理遗留锁。

## 6. 失败回滚与中断恢复

### 6.1 停服阶段

停服按账号顺序执行，每成功一个就记录到 `details.stopped`。如果第 N 个账号停止失败：

- 不再继续停剩余账号，也不做文件替换或 npm 安装；
- 重新拉起已停的账号（以及失败的账号，如果它实际已停），其余仍在运行的账号不动；
- 写入 `failed` 并通知恢复成功的账号；若拉起旧服务失败，`errors` 保留原因，状态里 `rolledBack` 反映结果。

### 6.2 `rebuild` 交换与启动失败

每个包有 `dist`、`staged`（`.dist.next`）、`backup`（`.dist.prev`），并记录原本是否存在 `dist`：

- 正常路径：当前 `dist` 移到 `backup`，`staged` 移到 `dist`，所有包完成后删除 `backup`。
- 交换中途失败：`swapRebuildPackages` 内部先调用幂等的 `restoreRebuildPackages`；外层 catch 再兜底一次。恢复逻辑按“backup 是否存在 / 原本是否有 dist”判断，不能误删尚未交换的旧 `dist`，也不能把新代码留在 `dist` 里。
- 回滚不完整时：不启动任何账号，避免运行“代码文件与进程版本不一致”的混合状态，状态写 `rolledBack=false`，要求人工按 `wemind update-status` 和日志处理。
- 替换成功但新版本启动校验失败：先停掉本次拉起的全部新进程；确认停干净后再回滚文件并启动旧版本。若新进程无法停干净，不回滚文件，防止磁盘旧代码与仍在跑的新进程混杂。

### 6.3 `upgrade` 安装与启动失败

`upgrade` 在同一套锁/状态/通知下执行，但失败处理按 npm 的特性调整：

- npm 全局目录从当前 CLI 的 `npmRoot` 推导 prefix，安装命令显式带 `--prefix`，避免装到另一个 Node/npm 对应的全局目录。
- `npm install` 失败：先检查旧 CLI 是否仍然完好（版本校验）；若旧文件被破坏，重装 `oldVersion` 并再次校验；恢复服务前必须确认旧版本可用。
- npm 安装成功但新版本执行或启动校验失败：重新安装旧版本 CLI 并校验，再拉起旧服务；已安装的 TUI 同步尝试回滚，但 TUI 回滚失败仅记录 warning，不阻塞 CLI 恢复。
- `--no-restart`：替换/升级成功后不启动账号，也不写“服务已恢复”的通知；失败时如果 service 之前被停掉，仍按原计划恢复。

### 6.4 编排器中途死亡

`recoverStaleApply` 在下一次 `wemind rebuild` / `wemind upgrade` 开始时、拿到锁之前触发；它只接管“锁的 pid 已死且状态不是终态”的遗留更新：

- 状态还在 `scheduled`/`waiting`/`building`：服务尚未改动，标记 failed 并释放锁。
- `rebuild` 在 `stopping`/`swapping`/`starting`：按记录停止可能已拉起的新进程，幂等恢复文件，重新拉起原来正在运行的账号。
- `upgrade` 在 `stopping`/`installing`/`starting`：停止可能已拉起的新进程，校验/必要时重装旧 CLI 与 TUI，重新拉起旧服务。
- 恢复后写入 `failed` 与 `rolledBack`，能定位到原账号时写微信通知；计划文件丢失无法恢复时明确标记为“无法自动回滚”。

信号处理（`SIGINT`/`SIGTERM`）也走同一套恢复思路：先异步恢复已进入的阶段，再退出，避免信号把编排器打断在换文件中间。

## 7. 结果通知

更新结果写到受影响账号目录的 `apply-notice.json`；daemon 启动时和运行期间轮询领取通知并通过微信发送给登录者。

- 通知文件用原子写入和 rename 认领，避免半写文件被读到。
- 发送/领取失败不会直接丢弃：重试次数记在 `attempts`，小于 3 次时回写重试；达到 3 次写日志放弃，防止坏数据无限重发。
- `--no-restart` 不写“服务已恢复”类通知；重建/升级是否成功仍通过 `wemind update-status` 查看。

## 8. 使用约定

```powershell
# 源码运行中更新（先隔离构建，30 秒后自动替换并重启）
wemind rebuild

# npm 全局安装版升级
wemind upgrade

# 查看最近一次更新的状态、错误和日志路径
wemind update-status

# 源码开发者直接构建（检测到服务运行会拒绝写入 dist）
npm run build
```

- 发起 `rebuild`/`upgrade` 的命令不会立刻停服务，此时回复仍能正常发出；真正停服由独立编排器在延迟后执行。
- `wemind rebuild` 只能在源码仓库内执行，或通过 `WEMIND_REPO_ROOT` 指定源码仓库；npm 全局安装版请用 `wemind upgrade`。
- 有未完成任务时默认在真正停服前取消更新并通知，不打断任务；发起更新的执行者自己的任务会自动排除，不会被自己阻塞。确需更新加 `--force`（`upgrade` 也可用 `--yes`）。
- 服务停服/替换失败后不要手工继续 `npm run build` 或反复 `start`：先 `wemind update-status` 看状态和日志，再按提示处理。

## 9. 边界与已知限制

- 回滚范围只覆盖构建产物、CLI/TUI 包与已记录的服务进程，不包含账号数据、配置 schema、外部服务状态。
- Windows 依赖 `schtasks` 可用；Linux 优先 `systemd-run --user`，不可用时回退 detached 进程；POSIX detached 进程仍受当前用户会话权限约束，极端环境可能无法创建后台进程，此时命令直接报错且不排期。
- 停服和新进程拉起都依赖现有 `process-lifecycle` / runner 能力；若底层进程状态本身不可判定，恢复可能标记为不完整（`rolledBack=false`）并留日志，不会假装成功。
- Windows 的 `.cmd` 经 shell 启动，环境变量通过 `run.json` 传递，避免 cmd 引号/特殊字符破坏；但计划任务若被系统策略禁用，排期会直接失败并释放锁，不影响运行中服务。
- 本设计经过单元与集成测试覆盖（锁互斥、陈旧锁恢复、部分交换回滚、调度文件、启动校验与通知重试）；未替代真实机器上的运维验收。
