/**
 * 所有受 WeMind 驱动的 agent 都必须知道的更新规则。
 * 用实际的 CLI 调用前缀替换 `wemind`：源码运行与未安装到 PATH 的临时安装也能照抄命令。
 */
export function updateRuleHint(cli: string = "wemind"): string {
  return [
    "## WeMind 更新规则",
    "需要让运行中的 WeMind 应用最新代码时：",
    `- 源码运行：只用 \`${cli} rebuild\`；npm 全局安装：只用 \`${cli} upgrade\`。`,
    "- 不要直接运行 `npm run build` / tsdown 覆盖运行中的 `dist`。",
    `- 不要手工 \`kill\` / \`taskkill\` / \`${cli} stop\` / \`stop\` / \`restart\` 当前 WeMind 进程，会连带杀掉你自己；重启只能通过上述安全更新命令完成。`,
    `- 执行后用 \`${cli} update-status\` 查看结果；未明确授权不要加 \`--force\` / \`--yes\`。`,
  ].join("\n");
}
