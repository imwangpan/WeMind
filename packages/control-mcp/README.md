# @wemind/control-mcp

把运行中的 WeMind daemon 的任务能力暴露给本机 Agent 的 **stdio MCP bridge**。

它不是微信接入端：不轮询微信、不持有 bot token，只连 daemon 在 `127.0.0.1` 上开的本地控制 MCP 端点。daemon 没在跑时，bridge 会直接提示“先运行 `wemind start`”并退出；daemon 启动后重跑即可。daemon 重启后，下一次调用会重新读取 `control-mcp.json` 并自动重连。

> 实验包，尚未发布到 npm。下面的命令按源码构建后的产物写。

## 安装 / 构建

```bash
npm install
npm run build
node packages/control-mcp/dist/index.js
```

daemon 侧会自动启动控制端点（`WEMIND_CONTROL_MCP=0` 可关闭），并把地址与一次性令牌写进账号目录的 `control-mcp.json`（`0600`，daemon 退出时删除）。bridge 默认读这个文件；也可以用环境变量指定：

| 变量                     | 作用                                                  |
| ------------------------ | ----------------------------------------------------- |
| `WEMIND_CONTROL_URL`     | daemon 的 MCP 地址，例如 `http://127.0.0.1:54321/mcp` |
| `WEMIND_CONTROL_TOKEN`   | 与 URL 配套的 Bearer token；两个变量必须同时设置      |
| `WEMIND_CONTROL_RUNTIME` | 直接指定 `control-mcp.json` 的路径（优先于账号目录）  |
| `WECHAT_DATA_DIR`        | 账号数据目录；不设时用 `WECHAT_ACCOUNT` 推导          |

## MCP 客户端配置（stdio）

```json
{
  "mcpServers": {
    "wemind_control": {
      "command": "node",
      "args": ["/绝对路径/WeMind/packages/control-mcp/dist/index.js"]
    }
  }
}
```

Windows 上让客户端用 `process.execPath` 或 `node.exe` 启动这个 JS 文件，不要直接启动 `.cmd` / `.bat`。

## 工具

| 工具                   | 作用                                                                |
| ---------------------- | ------------------------------------------------------------------- |
| `wemind_daemon_status` | daemon 版本、pid、登录者、数据目录、任务计数                        |
| `wemind_task_list`     | 列出该账号的任务（编号、agent、状态、轮次、cwd、最近输出）          |
| `wemind_task_status`   | 按编号查一条任务                                                    |
| `wemind_task_dispatch` | 派发后台任务，立即返回 `task_id`；worker 看不到当前对话，指令要写全 |
| `wemind_task_inject`   | 给“等你回复”的任务补一句话                                          |
| `wemind_task_stop`     | 结束一条任务，或 `task_id: "all"` 结束全部                          |

这些工具只操作 daemon 登录者（`owner`）的任务，参数里没有用户、命令、参数或 shell。`wemind_task_dispatch` 的 `cwd` 必须是已存在的绝对目录；网络路径（UNC）会被拒绝。

## HTTP 直连

支持 Streamable HTTP 的客户端可以跳过 bridge，直接连 `control-mcp.json` 里的 `url`，并带 `Authorization: Bearer <token>`。`/health` 不需要 token，可用于探活。

也可以让 daemon 直接打印配置：

```bash
wemind control-mcp print-config          # HTTP，带 token
wemind control-mcp print-config --stdio  # stdio bridge
```

daemon 侧设 `WEMIND_CONTROL_AUTH=0` 时关闭 Bearer（只保留 Host/Origin），`print-config` 会自动省略 `Authorization`。这是 daemon 的开关，不是 bridge 的环境变量。

## 故障排查

- **找不到控制端点**：先确认 daemon 在跑（`wemind list`），再看账号目录下有没有 `control-mcp.json`；如果设了 `WEMIND_CONTROL_MCP=0`，把它去掉。
- **401**：token 过期或不是当前 daemon 进程写的；bridge 会在下一次调用时重读 `control-mcp.json`，再试一次即可。
- **连接被拒绝**：daemon 刚退出或端口已关闭；启动 daemon 后重试；bridge 不需要重启。
- **工具返回“没有 #N 号任务”**：任务编号属于当前登录者，换账号或任务已被结束都会查不到。

完整说明见 [`docs/接入方案/接入-控制-MCP.md`](../../docs/接入方案/接入-控制-MCP.md)。
