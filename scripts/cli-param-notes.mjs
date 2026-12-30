/**
 * 「命令参考」里参数说明的唯一来源。
 *
 * 为什么放在脚本里而不是文档里：写法（`--bin X`）由 `manage.ts` 的 `helpText()` 生成，
 * 说明要跟着它走。生成时会把两边对齐——`helpText()` 里有、这里没有，直接报错；
 * 这里写了但代码里已经没有这个参数，也报错。这样加参数的人一定会被提醒补说明。
 *
 * 键的写法：
 *   "--key"             所有命令通用
 *   "login --label"     只对这一条命令生效（同一个参数在不同命令含义不同时用）
 */
export const PARAM_NOTES = {
  "<key|label>":
    "账号选择：写账号目录名（key）或别名（label）。多数命令不写就用默认账号；破坏性命令必须写明。",
  "--key":
    "指定账号，写目录名（key）或别名（label）都行。不写时多数命令用默认账号；logout / delete 这类破坏性命令必须写清楚是哪个账号。",
  "--json": "输出机器可读的 JSON，给脚本或 Agent 解析；调试时看人读的文字就别加。",
  "--dry-run": "只显示将要写什么、不发出去也不动文件。第一次安装或抓环境快照前，建议先跑一遍。",
  "--all":
    "指「所有已登记账号」。start 用它一次拉起全部账号（开机自启就是这么跑的）；autostart install 默认就是全部，写不写都一样。与 --key / --label 互斥。",

  "login --label":
    "给这次登录的账号起个别名，之后 list 和 --label 都能用它。不写就用 botId 派生的 key 当名字。",
  "login --start": "登录成功后顺手把这个账号的 daemon 启动起来。只登录、不打算常驻时不要加。",
  "login --default":
    "把这个账号设为默认账号。首个账号自动成为默认，不用加；第二个起登录时默认会询问，脚本里可用它直接确认。",
  "login --no-default": "不把这个账号设为默认，也不询问。",

  "log --lines": "显示最后多少行，默认 50，允许 1–2000。排查时临时调大，别长期开太大。",
  "log --errors": "只看错误行，先过滤掉正常日志再看。",
  "log --file":
    "看轮转出去的历史日志：1 是最近一份，数字越大越旧。不写就看当前 daemon.log；文件不存在会直接说找不到。",

  "autostart --key": "只给这一个账号装自启；与 --label 二选一，都不写就是全部账号。",
  "autostart --label": "用别名选出要装自启的那个账号；别名对应多个账号时会报错并让你改用 --key。",

  "brain --bin":
    "换这个账号大脑用的可执行文件（名字或路径）。同一个 agent 装了两份、或想走包装脚本时用。",
  "brain --args":
    "整段替换预设启动参数。不确定就别用：写少了会漏掉 ACP 子命令；只是想加参数请用 --extra-args。",
  "brain --extra-args": "在预设参数后面追加，不动原有 ACP 子命令，适合透传模型名之类的参数。",
  "brain --shell": "强制通过 shell 启动。Windows 的 .cmd / .bat 必须这样；Unix 下通常不需要。",
  "brain --no-shell": "不经过 shell，直接启动可执行文件；路径里有空格或要精确控制参数时更稳。",
  "brain --model": "覆盖这个 agent 的模型；写 auto 清掉覆盖，回到 agent 自己的默认。",
  "brain --restart":
    "写完 brain.json 后立刻重启该账号 daemon，让新配置马上生效；不加就等下次重启。",

  "config --file":
    "要改的文件，相对该 agent 的真实配置目录。默认取它的 settingsBase / mcpConfigFile / settings.json；只能指向这个目录里面，越界会被拒绝。",

  "control-mcp --http": "输出固定 hub HTTP 配置（地址 + 持久 token）；会先确保 hub 在运行。",
  "control-mcp --stdio":
    "输出固定 stdio 代理命令配置（wemind control-mcp proxy），不写账号/角色；代理按注入的环境身份或每次调用参数确定账号与角色。",
  "control-mcp --agent":
    "指定 Agent 名称：install/remove/status 按它操作真实配置；print-config --http 按该 Agent 的 MCP 配置类型（如 Cline/OpenCode）输出 HTTP 条目。",
  "tui --install": "打开面板前先全局安装最新 TUI；不写时如果还没装，会先告诉你装哪条命令。",
  "tui --from-file": "从本地元包 .tgz 安装；平台包仍从 registry 取（需已缓存或联网）。",
  "upgrade --tag": "升级到哪个 npm dist-tag，默认 latest；测试版用 beta。",
  "upgrade --yes": "有未完成任务时也继续；不加时交互确认，非交互环境会拒绝。",
  "upgrade --force": "与 --yes 相同：有未完成任务时也继续升级，不打断任务。",
  "upgrade --delay": "排期后延迟多少秒再执行（默认 30 秒），给当前回复留出发送时间。",
  "upgrade --no-restart": "升级后不重启之前运行的 daemon；默认只重启升级前正在运行的账号。",
  "upgrade --dry-run": "只打印升级计划，不停止服务、不安装。",
  "upgrade --runner": "重启时用的 runner，默认沿用 WEMIND_RUNNER；可选 builtin 或 pm2。",
  "rebuild --delay": "构建完成后延迟多少秒再停服务替换（默认 30 秒），给当前回复留出发送时间。",
  "rebuild --force": "到点仍有未完成任务也继续替换并重启；不加时会自动取消，不打断任务。",
  "rebuild --no-restart": "替换后不启动账号；默认会重启之前运行的账号并做就绪校验。",
  "rebuild --runner": "重启时用的 runner，默认沿用 WEMIND_RUNNER；可选 builtin 或 pm2。",
  "rebuild --dry-run": "只打印将构建的包、运行中的账号和等待时间，不构建、不排期。",
  "task --agent": "这条任务交给哪个 agent 跑；不写就用当前的默认任务大脑。",
  "task --cwd":
    "这条任务在哪个目录里跑。不写就用该账号 worker 的默认工作区，不会拿你终端当前目录顶替。",
  "task-list --limit": "只显示最新 N 条，默认 50；想翻更早的记录再调大，别长期开太大。",
  "task-show --full":
    "输出完整任务内容：排队消息和最近结果不再截断，适合要贴给 agent 或排查长回复时用。",
  "task-reply --from":
    "发送方任务编号。worker 给别的任务发消息时必填；同时决定消息来源，不能用来冒充别的任务。",
  "task-reply --expects-reply": "让对方在合适的时候显式回一条；只是提示，不保证对方一定回复。",
  "task-reply --request-id": "幂等键；同一个 requestId 重复调用不会重复入队（daemon 重启后失效）。",
  "task-whoami --task": "显式指定任务编号（不猜）；不加时按 WEMIND_TASK_ID 或父进程链推断。",
  "task-handoff --agent": "这个本地会话属于哪个 agent；不写就用该任务/账号的默认 worker agent。",
  "task-handoff --cwd": "本地会话原来的工作目录（绝对路径）；不写就用该账号 worker 默认工作区。",
  "task-handoff --summary": "给这条任务的一句话摘要；不写就取会话 ID。",

  "chat --key": "查哪个账号（写 key 或 label）；不写就是默认账号（`accounts.json` 的 default）。",
  "chat --limit": "只显示最近 N 条，默认 list 20 / show 20 / search 10；翻更早的记录时调大。",
  "chat --agent": "只看某个 agent 的会话（例如 brain、claude-code），不写就是全部。",
  "chat --days": "只看最近 N 天；不写就是全库（受保留策略决定，早于此的记录已经不存在）。",
  "chat --fuzzy": "允许中间多一个字也算命中，适合记错一两个字的场景；可能更慢、结果更散。",
  "chat --format":
    "导出格式：md（给人读）、jsonl（逐回合一行，给脚本）、csv（表格软件）。默认 md。",
  "chat --out": "导出到哪个文件或目录；写目录或不写时自动起名，落到数据目录的 exports 下。",
  "chat --session": "只导出这一场会话，写会话短编号或完整 id。",
  "chat --incremental": "从上次导出的位置接着追加，只对 jsonl 有效；同一份文件反复导出不会重复。",
  "chat --yes": "确认删除。清库不可撤销，不加就只打印提示、不动数据。",

  "workspace --role": "改哪一侧的默认工作区：brain（对话）或 worker（后台任务），默认 brain。",

  "adopt --label": "给登记进来的账号目录起个别名，方便以后用别名代替 key。",
};
