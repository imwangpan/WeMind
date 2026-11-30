/**
 * 控制 MCP 的使用说明。
 *
 * 同一份文本用在三处：MCP initialize 的 `instructions`、`wemind_help` 工具、
 * `wemind control-mcp instructions`。写给 Agent 看，保持短、可执行，不写实现细节。
 */
export const CONTROL_MCP_GUIDE = `WeMind control MCP controls a WeMind daemon already running on this machine.
It does NOT receive or send WeChat messages. It only manages the daemon owner's background tasks.

Prerequisites
- The daemon must be running: \`wemind start\` (or \`wemind start --all\`).
- stdio clients: \`wemind control-mcp proxy\` (the CLI must be installed).
- HTTP clients: \`wemind control-mcp print-config\` prints the URL and headers.
- If the daemon is not running, this server cannot work; do not try to start a second WeChat bot.

Tools
- \`wemind_daemon_status\`: check whether the daemon is reachable and see task counts.
- \`wemind_task_list\`: list tasks owned by the daemon account.
- \`wemind_task_status\`: read one task by id.
- \`wemind_task_dispatch\`: start a background worker task and return its task id immediately.
- \`wemind_task_inject\`: reply to a task that is waiting for input.
- \`wemind_task_stop\`: stop one task, or all tasks with \`task_id: "all"\`.
- \`wemind_help\`: print this guide again.

How to delegate
1. Call \`wemind_daemon_status\` first.
2. Write a self-contained instruction for \`wemind_task_dispatch\`. The worker cannot see this conversation, so include the goal, constraints, files, and expected output.
3. Tell the user the returned task id and that they can keep chatting; the worker reports in WeChat.
4. Use \`wemind_task_list\` / \`wemind_task_status\` to check progress, \`wemind_task_inject\` to answer a waiting task, and \`wemind_task_stop\` to stop one.

Do not use this server for trivial chat, for reading WeChat messages, or for tasks that depend on the current conversation. Use \`@wemind/wechat-mcp\` only when you want to be the WeChat bot itself; it cannot run while the daemon is running.

Configuration
- \`wemind control-mcp print-config\`: HTTP JSON config (includes Authorization when auth is enabled).
- \`wemind control-mcp print-config --stdio\`: stdio proxy config.
- \`wemind control-mcp instructions\`: print this guide.
- \`WEMIND_CONTROL_MCP=0\`: disable the local control endpoint.
- \`WEMIND_CONTROL_AUTH=0\`: disable Bearer auth on loopback (Host/Origin checks remain).`;
