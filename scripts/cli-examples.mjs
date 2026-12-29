/**
 * 命令参考里的「示例」列。
 *
 * 为什么单独一份：示例不是从代码能推出来的，只能人写；但写漏、写错又不会被发现。
 * 所以按 `helpText()` 的写法原文做键，缺一条 `npm run docs:tables` 直接报错；
 * 改写法原文会连带提醒改示例，防止示例和真实参数脱节。
 */
export const CLI_EXAMPLES = {
  "login [--label 名] [--start] [--default|--no-default]": "wemind login --label 工作号 --start",
  list: "wemind list",
  "log [key|label] [--lines N] [--errors] [--file N]": "wemind log --errors --lines 200",
  start: "wemind start",
  "start <key|label> [<key>…]": "wemind start 工作号",
  stop: "wemind stop",
  "stop <key|label> [<key>…]": "wemind stop 工作号",
  restart: "wemind restart",
  "restart <key|label> [<key>…]": "wemind restart 工作号",
  "restart --detach [--delay 秒]": "wemind restart --detach --delay 20",
  "autostart install [--all|--key <key>|--label 名]": "wemind autostart install --all",
  "autostart status": "wemind autostart status",
  "autostart uninstall": "wemind autostart uninstall",
  'brain set <agent 名|auto> [--bin X] [--args "…"] [--extra-args "…"] [--shell|--no-shell] [--model X|auto] [--restart] [<key|label>]':
    "wemind brain set claude-code --model auto --restart 工作号",
  "brain unset|check|show [<key|label>]": "wemind brain check 工作号",
  "agent list|show|guide|spec|probe|check|verify [...]": "wemind agent guide --message",
  "config show|home-mode|reload [--key <key|label>]": "wemind config reload",
  "chat list|show|turn|search|stats [--limit N] [--agent 名字] [--days N] [--fuzzy] [--key <key|label>]":
    "wemind chat search 报错 --days 7 --fuzzy",
  "chat export [--format md|jsonl|csv] [--out 路径|目录] [--session 会话] [--days N] [--incremental] [--key <key|label>]":
    "wemind chat export --format md --days 3",
  "chat clear --days N --yes [--key <key|label>]": "wemind chat clear --days 30 --yes",
  "chat config [days 3|7|14|30|0] [max-mb N|0] [on|off] [--key <key|label>]":
    "wemind chat config days 14 max-mb 500",
  "memory [status|list|search|show|history|export|save|forget|rollback|purge] [...args] [--key <key|label>]":
    "wemind memory search 项目约定 --scope all",

  "config reply-style [concise|off] [--key <key|label>]": "wemind config reply-style concise",
  "config delegation [auto|off] [--key <key|label>]": "wemind config delegation off",
  "config agent show|get|set|unset|edit <agent> [<file#键路径>] [值] [--file <相对路径>]":
    "wemind config agent set codex model gpt-5",
  "config wechat show|edit <agent>": "wemind config wechat show codex",
  "mcp list|enable|disable|add|remove [--key <key|label>]": "wemind mcp list",
  "control-mcp print-config [--http|--stdio] [--key <key|label>]":
    "wemind control-mcp print-config --stdio",
  "control-mcp proxy [--key <key|label>]": "wemind control-mcp proxy",
  "control-mcp hub start|stop|status|restart [--json]": "wemind control-mcp hub status --json",
  "control-mcp install --agent <name> [--key <key|label>] [--dry-run] [--json]":
    "wemind control-mcp install --agent codex --dry-run",
  "control-mcp remove --agent <name> [--json]": "wemind control-mcp remove --agent codex",
  "control-mcp status --agent <name> [--json]": "wemind control-mcp status --agent codex",
  "control-mcp instructions": "wemind control-mcp instructions",
  "tui [--install]": "wemind tui --install",
  "tui install [--from-file 包.tgz]": "wemind tui install",
  "tui status": "wemind tui status",
  "tui uninstall": "wemind tui uninstall",
  "upgrade [--tag latest|beta] [--force|--yes] [--delay <秒>] [--no-restart] [--dry-run] [--runner builtin|pm2]":
    "wemind upgrade --tag beta --yes",
  "rebuild [--force] [--delay <秒>] [--runner builtin|pm2] [--no-restart] [--dry-run]":
    "wemind rebuild",
  "update-status": "wemind update-status",
  "workspace show|set <绝对路径>|reset [--role brain|worker]":
    "wemind workspace set D:\\work\\demo",
  "env capture|show|clear [--dry-run]": "wemind env show",
  "logout <key|label>": "wemind logout 工作号",
  "delete <key|label>": "wemind delete 工作号",
  "label <key|label> <新别名>": "wemind label 工作号 主力号",
  "set-default <key|label>": "wemind set-default 工作号",
  "adopt <key> [--label 名]": "wemind adopt default --label 工作号",
  "allowlist <key|label>": "wemind allowlist 工作号",
  "allow <key|label> <userId>": "wemind allow 工作号 wxid_abc",
  "revoke <key|label> <userId>": "wemind revoke 工作号 wxid_abc",
  version: "wemind version",
  help: "wemind help",
  finalize: "wemind finalize",
  "session <list|new|resume|rename|delete> [参数]": "wemind session list --page 2",
  'task "<任务描述>" [--cwd 目录] [--agent <名字>] [<key|label>] [--json]':
    'wemind task "检查登录页" --agent codex --cwd D:\\work\\demo',
  "task-list [<key|label>] [--json] [--limit N]": "wemind task-list --json --limit 10",
  "task-status [<key|label>]": "wemind task-status",
  "task-whoami [<key|label>] [--task <编号>] [--json]": "wemind task-whoami --json",

  'task-reply <编号> "正文" [<key|label>] [--from <编号>] [--expects-reply] [--request-id <id>] [--json]':
    'wemind task-reply 51 "看一下日志" --from 52 --expects-reply --json',
  "task-show <编号> [<key|label>] [--json] [--full]": "wemind task-show 51 --json --full",
  "task-resume-all [<key|label>]": "wemind task-resume-all",
  "task-stop <编号|all> [<key|label>] [--json]": "wemind task-stop 3 --json",
  "task-end <编号|all> [<key|label>] [--json]": "wemind task-end 3 --json",
  "task-restore [编号|关键词] [<key|label>]": "wemind task-restore 3",
  "task-handoff <会话 ID> [<key|label>] [--agent <名字>] [--cwd <目录>] [--summary <摘要>]":
    "wemind task-handoff 3f2c9a10-... --agent claude-code --cwd D:\\work\\demo",
  "task-computer-continue <编号> [<key|label>]": "wemind task-computer-continue 3",
};
