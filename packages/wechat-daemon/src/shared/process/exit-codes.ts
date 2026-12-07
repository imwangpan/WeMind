/**
 * daemon 退出码里「需要特殊处理」的那几个。分开放，daemon 与后台守护进程都能引，不互相依赖。
 *
 * - 75：同账号已有 daemon 在跑 → 重拉无益（见 watchdog-runner.ts 的 DAEMON_ALREADY_RUNNING_EXIT_CODE）
 * - 78：大脑配置错误 → 重拉无益（见 brain-agents.ts 的 BRAIN_CONFIG_EXIT_CODE）
 * - 76：daemon 自己要求重启（`wemind_daemon_restart`）→ 后台守护进程立刻重拉、不算崩溃
 */
export const DAEMON_SELF_RESTART_EXIT_CODE = 76;
