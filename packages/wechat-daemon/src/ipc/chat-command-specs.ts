import { isAgentName } from "../agents/brain-agents.js";

/**
 * 微信指令表：**解析与帮助是同一张表**（一处改动不会让「帮助里写的」和「真正认的」不一致）。
 *
 * 为什么独立成模块：`manage.ts`（CLI 侧）要用它渲染 `wemind help`，而 `manage.ts` **不能** import `index.ts`
 * （那会把 daemon、长轮询、账户状态全拖进每次 CLI 调用）。所以这里保持**无副作用**：不读环境、不碰磁盘、
 * 不在模块加载时解析任何东西——只做纯字符串匹配。
 *
 * 解析规则（与既有 parseControl/parseTaskControl 一致，**整串锚定**）：
 *  - 「整串锚定」意味着 `帮助我写代码`、`mcp 是什么`、`任务很重要` 都是**普通消息**（照旧转给大脑）；
 *  - `任务 <agent 名>：正文` 里的「冒号前」必须**恰好是一个已知 agent 名**才算指定 agent，
 *    所以 `任务 明天：去买菜`、`> nav: 去某地` 仍是普通内容（不会因为带冒号就被误当成指定 agent）；
 *  - `#<数字> 正文` 只在 `#`/`＃` 后跟纯数字时才寻址（`#abc 你好` 是普通消息；`#1 号文件在哪` 说的是「1 号文件」，
 *    数字后紧跟「号」也按普通消息，见 task.reply 的 match）；编号与正文之间允许空格或全角冒号（`#2：继续`），
 *    但**不允许半角冒号**（`#1:30 开会` 是时间，不是给 1 号任务回话）；
 *  - 中文写法与斜杠写法**等价**；`/ai` 家族是统一入口（`/ai`、`/ai brain X`、`/ai task X`）。
 */

/** 全角 → 半角：Ａ-Ｚ、ａ-ｚ、０-９、标点（，＃／－ 等），以及全角空格。指令匹配前先折叠，
 *  这样「结束任务 １，３」和「结束任务 1,3」是同一条指令。 */
export function foldWidth(input: string): string {
  return input
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ");
}

/**
 * 解析任务编号列表：`1,3`、`1 3`、`2-5`、`1,3-5` 混写都行（`#` 前缀可有可无）。
 * 无法整体解析时返回 null（调用方据此把消息交回大脑，不误吃）。
 */
export function parseTaskIdList(raw: string): number[] | null {
  const parts = foldWidth(raw)
    .trim()
    .split(/[\s,、]+/)
    .filter(Boolean);
  if (!parts.length) return null;
  const ids = new Set<number>();
  for (const part of parts) {
    const m = part.match(/^#?(\d+)(?:-(\d+))?$/);
    if (!m) return null;
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (from < 1 || to < from || to - from > 99) return null; // 单条指令最多 100 个编号，防手滑
    for (let id = from; id <= to; id++) ids.add(id);
  }
  return ids.size ? [...ids].sort((a, b) => a - b) : null;
}

export type ChatCommand =
  /** mcp 列表（沿用旧 kind 名，历史测试与调用方不受影响）。 */
  | { kind: "list" }
  /** 新会话（可命名）。 */
  | { kind: "new"; name?: string }
  | { kind: "add"; name: string }
  | { kind: "remove"; name: string }
  /** 会话列表（分页）。 */
  | { kind: "sessions"; page?: number }
  /** 恢复（切回）某个旧会话。 */
  | { kind: "resume"; ref: string }
  | { kind: "rename"; ref: string; name: string }
  | { kind: "delete"; ref: string }
  /** 「大脑」：当前大脑 Agent + 常用指令（比 `ai` 短：不列全部 agent 与进程池）。 */
  | { kind: "brainOverview" }
  /** 「上下文」/「用量」：当前对话的上下文占用（agent 自报，不是实时值）。 */
  | { kind: "contextUsage" }
  /** 「停止」：中断正在跑的这一轮（不结束会话，不重建进程）。 */
  | { kind: "stopTurn" }
  /** AI 总览：可选 agent + 当前对话大脑 / 默认任务大脑 / 池中进程。 */
  | { kind: "ai" }
  /** 切换对话大脑（无参 = 显示当前）。 */
  | { kind: "brain"; target?: string }
  /** 切默认任务大脑（本次运行内一直生效；不写 brain.json）。 */
  | { kind: "workerBrain"; target?: string }
  /** 生成切换用摘要并写入磁盘。 */
  | { kind: "handoff" }
  /** 临时放行敏感文件（凭证/状态文件）的外发窗口。 */
  | { kind: "allowSensitive"; minutes?: number }
  /** 退出「收件人」模式：之后的文字与附件重新交给大脑。 */
  | { kind: "toBrain" }
  /** 查看 / 设置 brain 默认工作区（登录者）。 */
  | { kind: "workspace"; path?: string; reset?: boolean }
  /** 微信独享配置：只读查看（登录者，确定性入口）。 */
  | { kind: "wechatConfig"; action: "show"; agent: string }
  | { kind: "help" };

export type TaskCommand =
  /** 派发任务 / 给任务回话（可选指定 agent）。 */
  | { kind: "toWorker"; text: string; agentToken?: string }
  /** 结束任务（无 id = 唯一那条；`all` = 全部；`ids` = 多条）。 */
  | { kind: "end"; id?: number | "all"; ids?: number[] }
  /** 停止任务（只发 `session/cancel`，不杀进程、不删记录）。 */
  | { kind: "stop"; id?: number | "all"; ids?: number[] }
  /** 向指定编号的任务回话。 */
  | { kind: "reply"; id: number; text: string }
  /** 只把某条任务设为「收件人」（不产生文本回合）：之后的文字、图片、文件都交给它。 */
  | { kind: "recipient"; id: number }
  /** 只停这一轮； `bare` = 没带编号（停当前收件人，没收件人就是大脑）。 */
  | { kind: "stop"; id?: number | "all"; ids?: number[]; bare?: true }
  /** 设/查常驻收件人：`id` = 设为 #N，`off` = 回到大脑，都不给 = 查询当前交给谁。 */
  | { kind: "defaultRecipient"; id?: number; off?: boolean }
  /** 任务列表。 */
  | { kind: "tasks" }
  /** 某条任务的完整最近结果（列表里只有 80 字摘要）。 */
  | { kind: "taskResult"; id: number }
  /** 「任务」：任务条数 + 常用指令。 */
  | { kind: "overview" }
  /** 把「待继续」的任务全部恢复运行。 */
  | { kind: "resumeAll" }
  /** 恢复已结束任务：带编号直接恢复，带关键词（或不带）只列候选。 */
  | { kind: "restore"; id?: number; query?: string }
  /** 把任务交回电脑继续（必带编号）。 */
  | { kind: "computerContinue"; id: number };

/** owner-only 的指令：非登录者发送 → 短提示拒绝，**不**转发给大脑（避免大脑替用户执行越权动作）。 */
export const OWNER_ONLY_KINDS: ReadonlySet<ChatCommand["kind"]> = new Set([
  "brainOverview",
  "ai",
  "brain",
  "workerBrain",
  "handoff",
  "allowSensitive",
  "workspace",
  "wechatConfig",
]);

export function isOwnerOnly(cmd: ChatCommand): boolean {
  return OWNER_ONLY_KINDS.has(cmd.kind);
}

export type CommandSection = "session" | "task" | "brain" | "mcp" | "misc";

export type CommandSpec<C> = {
  id: string;
  section: CommandSection;
  /** 仅登录者可用（兜底校验：微信平台只发送登录者的消息，正常不会触发）。 */
  ownerOnly?: boolean;
  /** 帮助里的中文写法。 */
  zh: string;
  /** 等价的斜杠写法（无则省略）。 */
  slash?: string;
  /** 等价的 CLI 命令（`wemind help` 与文档用）。 */
  cli?: string;
  brief: string;
  /**
   * 文档里要列出的全部等价写法。必须都是 `match` 认得的写法（占位符换成真值后要能解析），
   * 文档表格由它生成；漏写别名只会让文档少列，不影响解析。
   */
  variants: string[];
  match: (t: string) => C | null;
};

/** 可作为 agent 名的集合（小写）：`任务 <agent 名>：正文` 的判定表；`auto` 也算（自动探测）。 */
function agentTokenOk(token: string): boolean {
  // 坏定义也要接住：否则「任务 bad：…」会被当成普通正文发给大脑，用户看不到定义哪里坏了。
  return isAgentName(token);
}

/** 中文里常见的「页」写法：`会话列表 2` / `会话列表 第2页` / `会话列表 2 页`。 */
const PAGE_SUFFIX = String.raw`(?:\s*第?\s*(\d+)\s*页?)?`;

export const COMMAND_SPECS: CommandSpec<ChatCommand>[] = [
  {
    id: "mcp.list",
    section: "mcp",
    zh: "mcp",
    slash: "/mcp",
    brief: "列出可选/已激活的 MCP",
    variants: ["mcp", "/mcp", "列出 mcp", "mcp list"],
    match: (t) => (/^(?:\/?mcp|列出\s*mcp|mcp\s*list)$/i.test(t) ? { kind: "list" } : null),
  },
  {
    id: "mcp.add",
    section: "mcp",
    zh: "加载 <名字>",
    brief: "加载一个 MCP（managed：下条消息生效；direct：原样转给 Agent 处理）",
    variants: ["加载 <名字>", "load <名字>"],
    match: (t) => {
      const m = t.match(/^(?:加载|load)\s+(\S+)$/i);
      return m ? { kind: "add", name: m[1] } : null;
    },
  },
  {
    id: "mcp.remove",
    section: "mcp",
    zh: "卸载 <名字>",
    brief: "卸载一个 MCP（managed：下条消息生效；direct：原样转给 Agent 处理）",
    variants: ["卸载 <名字>", "unload <名字>"],
    match: (t) => {
      const m = t.match(/^(?:卸载|unload)\s+(\S+)$/i);
      return m ? { kind: "remove", name: m[1] } : null;
    },
  },
  {
    id: "session.new",
    section: "session",
    zh: "新会话 [名字]",
    slash: "/new [名字]",
    cli: "wemind session new [名字] [<key|label>]",
    brief: "清空上下文重开（可命名）",
    variants: [
      "新会话",
      "新会话 <名字>",
      "重置",
      "清空上下文",
      "/new",
      "/new <名字>",
      "new session",
      "new session <名字>",
    ],
    match: (t) => {
      const m = t.match(/^(?:新会话|重置|清空上下文|\/new|new\s*session)(?:\s+([\s\S]+))?$/i);
      if (!m) return null;
      const name = m[1]?.trim();
      return name ? { kind: "new", name } : { kind: "new" };
    },
  },
  {
    id: "session.list",
    section: "session",
    zh: "会话列表 [页]",
    slash: "/sessions [页]",
    cli: "wemind session list [--page N] [<key|label>]",
    brief: "列出本人会话（← 当前 标当前）",
    variants: [
      "会话列表",
      "会话列表 <页>",
      "会话列表 第<页>页",
      "查看会话",
      "我的会话",
      "/sessions",
      "/sessions <页>",
      "/session",
    ],
    match: (t) => {
      const m = t.match(
        new RegExp(
          String.raw`^(?:会话列表|查看会话|我的会话|\/sessions?)` + PAGE_SUFFIX + "$",
          "i",
        ),
      );
      if (!m) return null;
      const page = m[1] ? Number(m[1]) : undefined;
      return page ? { kind: "sessions", page } : { kind: "sessions" };
    },
  },
  {
    id: "session.resume",
    section: "session",
    zh: "恢复会话 <序号|名字|id前缀>",
    slash: "/resume <同上>",
    cli: "wemind session resume <ref> [<key|label>]",
    brief: "切回旧会话（失败明确报错，不静默新建）",
    variants: ["恢复会话 <引用>", "回到会话 <引用>", "切换会话 <引用>", "/resume <引用>"],
    match: (t) => {
      const m = t.match(/^(?:恢复会话|回到会话|切换会话|\/resume)\s+([\s\S]+)$/i);
      return m ? { kind: "resume", ref: m[1].trim() } : null;
    },
  },
  {
    id: "session.rename",
    section: "session",
    zh: '重命名会话 <序号|名字|"带空格的名字"> <新名字>',
    slash: "/rename <同上>",
    cli: "wemind session rename <ref> <名字> [<key|label>]",
    brief: "给会话起名字（命名后不会被淘汰；旧名字带空格时用引号括起来）",
    variants: [
      "重命名会话 <引用> <新名字>",
      "会话重命名 <引用> <新名字>",
      "会话改名 <引用> <新名字>",
      "/rename <引用> <新名字>",
    ],
    match: (t) => {
      // 旧名字可能含空格：用 "" / “” / 「」 括起来才能和后面的新名字分开（§F81）。序号、单段名字照旧不用引号。
      const m = t.match(
        /^(?:重命名会话|会话重命名|会话改名|\/rename)\s+(?:"([^"]+)"|“([^”]+)”|「([^」]+)」|(\S+))\s+([\s\S]+)$/i,
      );
      if (!m) return null;
      const ref = (m[1] ?? m[2] ?? m[3] ?? m[4]).trim();
      const name = m[5].trim();
      return ref && name ? { kind: "rename", ref, name } : null;
    },
  },
  {
    id: "session.delete",
    section: "session",
    zh: "删除会话 <序号|名字|id前缀>",
    slash: "/delete <同上>",
    cli: "wemind session delete <ref> [<key|label>]",
    brief: "只删登记（agent 侧的历史记录不动）",
    variants: ["删除会话 <引用>", "删会话 <引用>", "/delete <引用>", "/del <引用>"],
    match: (t) => {
      const m = t.match(/^(?:删除会话|删会话|\/delete|\/del)\s+([\s\S]+)$/i);
      return m ? { kind: "delete", ref: m[1].trim() } : null;
    },
  },
  {
    id: "brain.overview",
    section: "brain",
    ownerOnly: true,
    zh: "大脑",
    cli: "wemind brain",
    brief: "看当前大脑 Agent（对话/任务）和常用指令",
    variants: ["大脑", "当前大脑"],
    match: (t) => (/^(?:大脑|当前大脑)$/i.test(t) ? { kind: "brainOverview" } : null),
  },
  {
    id: "brain.usage",
    section: "brain",
    zh: "上下文",
    slash: "/usage",
    brief: "看当前对话的上下文占用（agent 自报，不是实时值）",
    variants: ["上下文", "用量", "/usage"],
    match: (t) => (/^(?:上下文|用量|\/usage)$/i.test(t) ? { kind: "contextUsage" } : null),
  },
  {
    id: "brain.stopTurn",
    section: "brain",
    zh: "停止",
    brief: "中断正在跑的这一轮；会话和上下文都保留，可以直接接着说下一件事",
    // 不占 `/stop`：`/stop` 是停任务/停收件人（控制指令先解析，占了会把它吃掉）。
    variants: ["停止", "停下", "中断"],
    match: (t) => (/^(?:停止|停下|中断)$/i.test(t) ? { kind: "stopTurn" } : null),
  },
  {
    id: "agent.overview",
    section: "brain",
    ownerOnly: true,
    zh: "AI / AI 列表",
    slash: "/ai",
    cli: "wemind brain",
    brief: "看可选 agent 与当前配置",
    variants: ["AI", "AI 列表", "列出 AI", "/ai"],
    match: (t) => (/^(?:ai|ai\s*列表|列出\s*ai|\/ai)$/i.test(t) ? { kind: "ai" } : null),
  },
  {
    id: "agent.brain",
    section: "brain",
    ownerOnly: true,
    zh: "切换大脑 [agent 名|auto]",
    slash: "/brain [agent 名|auto]、/ai brain [agent 名|auto]",
    cli: "wemind brain switch <agent 名|auto>",
    brief: "换对话大脑，不用重启（失败自动退回原来那个）",
    variants: [
      "切换大脑",
      "切换大脑 <agent 名>",
      "切换大脑 auto",
      "AI 大脑 <agent 名>",
      "/brain <agent 名>",
      "/ai brain <agent 名>",
    ],
    match: (t) => {
      const m = t.match(/^(?:切换大脑|ai\s*大脑|\/brain)(?:[\s:：]+(\S*))?$/i);
      if (m) return { kind: "brain", ...(m[1] ? { target: m[1] } : {}) };
      // `/ai brain` 留在这里只为了让帮助表里的写法能解析；`ai\s*大脑` 不会吃 `/ai brain`。
      const b = t.match(/^\/ai\s+brain(?:[\s:：]+(\S*))?$/i);
      if (b) return { kind: "brain", ...(b[1] ? { target: b[1] } : {}) };
      return null;
    },
  },
  {
    id: "agent.workerBrain",
    section: "brain",
    ownerOnly: true,
    zh: "切换任务大脑 [agent 名|auto]",
    slash: "/worker [agent 名|auto]、/ai task [agent 名|auto]",
    cli: "wemind brain switch <agent 名> --worker",
    brief: "设默认任务大脑（本次运行内一直生效，不写 brain.json）",
    variants: [
      "切换任务大脑",
      "切换任务大脑 <agent 名>",
      "任务大脑 <agent 名>",
      "AI 任务 <agent 名>",
      "/worker <agent 名>",
      "/ai task <agent 名>",
    ],
    match: (t) => {
      const m = t.match(/^(?:切换任务大脑|任务大脑|ai\s*任务|\/worker)(?:[\s:：]+(\S*))?$/i);
      if (m) return { kind: "workerBrain", ...(m[1] ? { target: m[1] } : {}) };
      const w = t.match(/^\/ai\s+task(?:[\s:：]+(\S*))?$/i);
      if (w) return { kind: "workerBrain", ...(w[1] ? { target: w[1] } : {}) };
      return null;
    },
  },
  {
    id: "brain.handoff",
    section: "brain",
    ownerOnly: true,
    zh: "交接",
    slash: "/handoff",
    cli: "wemind brain handoff",
    brief: "生成当前会话摘要，切换后给新大脑接手",
    variants: ["交接", "会话交接", "/handoff"],
    match: (t) => (/^(?:交接|会话交接|\/handoff)$/i.test(t) ? { kind: "handoff" } : null),
  },
  {
    id: "misc.allowSensitive",
    section: "misc",
    ownerOnly: true,
    zh: "允许敏感文件 [分钟]",
    slash: "/allow-sensitive [分钟]",
    brief: "临时放行凭证/状态文件的外发（默认 2 分钟，最多 30；只在本进程有效）",
    variants: [
      "允许敏感文件",
      "允许敏感文件 <分钟>",
      "允许敏感文件 <分钟> 分钟",
      "允许发送敏感文件 <分钟>",
      "/allow-sensitive",
      "/allow-sensitive <分钟>",
    ],
    match: (t) => {
      // 整串锚定：`允许敏感文件` 才是指令，`允许敏感文件吗` 这类仍是普通消息。
      const m = t.match(/^(?:允许(?:发送)?敏感文件|\/allow-sensitive)(?:\s*(\d+)\s*分?钟?)?$/i);
      if (!m) return null;
      return m[1] ? { kind: "allowSensitive", minutes: Number(m[1]) } : { kind: "allowSensitive" };
    },
  },
  {
    id: "workspace.show",
    section: "brain",
    ownerOnly: true,
    zh: "工作区",
    slash: "/workspace",
    cli: "wemind workspace show",
    brief: "查看 brain 默认工作区",
    variants: ["工作区", "/workspace"],
    match: (t) => (/^(?:工作区|\/workspace)$/i.test(t) ? { kind: "workspace" } : null),
  },
  {
    id: "workspace.set",
    section: "brain",
    ownerOnly: true,
    zh: "设置工作区 <绝对路径>",
    slash: "/workspace set <绝对路径>",
    cli: "wemind workspace set <绝对路径> --role brain",
    brief: "设置 brain 默认工作区（新会话生效）",
    variants: ["设置工作区 <绝对路径>", "/workspace set <绝对路径>"],
    match: (t) => {
      const m = t.match(/^(?:设置工作区|\/workspace\s+set)\s+([\s\S]+)$/i);
      return m ? { kind: "workspace", path: m[1].trim() } : null;
    },
  },
  {
    id: "workspace.reset",
    section: "brain",
    ownerOnly: true,
    zh: "重置工作区",
    slash: "/workspace reset",
    cli: "wemind workspace reset --role brain",
    brief: "恢复 brain 默认工作区",
    variants: ["重置工作区", "/workspace reset"],
    match: (t) =>
      /^(?:重置工作区|\/workspace\s+reset)$/i.test(t) ? { kind: "workspace", reset: true } : null,
  },
  {
    id: "wechat.config",
    section: "brain",
    ownerOnly: true,
    zh: "微信配置 查看 <agent>",
    brief: "查看微信独享 overlay，不改真实配置",
    variants: ["微信配置 查看 <agent>"],
    match: (t) => {
      const m = t.match(/^微信配置\s+查看\s+(\S+)$/i);
      if (!m) return null;
      return {
        kind: "wechatConfig",
        action: "show",
        agent: m[1],
      };
    },
  },
  {
    id: "misc.help",
    section: "misc",
    zh: "帮助",
    slash: "/help",
    cli: "wemind help",
    brief: "这张表",
    variants: ["帮助", "指令", "命令", "/help", "/h"],
    match: (t) => (/^(?:帮助|指令|命令|\/help|\/h)$/i.test(t) ? { kind: "help" } : null),
  },
  {
    id: "task.toBrain",
    section: "task",
    zh: "回到大脑",
    slash: "/to-brain",
    brief: "退出收件人模式：之后的文字和附件重新交给大脑",
    variants: ["回到大脑", "返回大脑", "退出收件人", "/to-brain", "/tobrain"],
    match: (t) =>
      /^(?:回到大脑|返回大脑|退出收件人|\/to-?brain)$/i.test(t) ? { kind: "toBrain" } : null,
  },
];

export const TASK_COMMAND_SPECS: CommandSpec<TaskCommand>[] = [
  {
    id: "task.overview",
    section: "task",
    zh: "任务",
    brief: "看任务条数（按状态分开）和常用指令",
    variants: ["任务", "当前任务"],
    match: (t) => (/^(?:任务|当前任务)$/i.test(t) ? { kind: "overview" } : null),
  },
  {
    id: "task.dispatch",
    section: "task",
    zh: "任务 [<agent 名>：]正文",
    slash: "/task [<agent 名>] 正文",
    cli: 'wemind task "正文" [--agent <名字>] [--cwd 目录] [<key|label>] [--json]',
    brief: "派发新任务（一律新建，不追加到已有任务）；带 agent 名就由它执行（只影响这一条）",
    variants: [
      "任务：<正文>",
      "任务 <agent 名>：<正文>",
      "task：<正文>",
      "/task <agent 名> <正文>",
      "/task <正文>",
      "> <正文>",
    ],
    match: (t) => {
      // ① `任务：正文` / `task: 正文`（沿用旧写法，不带 agent 名）
      let m = t.match(/^(?:任务|task)[:：]\s*([\s\S]+)$/i);
      if (m) return { kind: "toWorker", text: m[1].trim() };
      // ② `任务 <agent 名>：正文` —— 冒号前必须恰好是已知 agent 名，否则整串都是正文
      m = t.match(/^(?:任务|task)\s+(\S+?)[:：]\s*([\s\S]+)$/i);
      if (m) {
        if (agentTokenOk(m[1]))
          return { kind: "toWorker", text: m[2].trim(), agentToken: m[1].toLowerCase() };
        return { kind: "toWorker", text: t.replace(/^(?:任务|task)\s+/i, "").trim() };
      }
      // ③ `/task <agent 名> 正文`（斜杠形式用空格分隔，agent 名同样必须命中）
      m = t.match(/^\/task\s+(\S+)\s+([\s\S]+)$/i);
      if (m && agentTokenOk(m[1]))
        return { kind: "toWorker", text: m[2].trim(), agentToken: m[1].toLowerCase() };
      // 这里必须用**整串**重匹配：上面的 m 已按「/task X Y」切走，`/task 明天 去买菜` 会只剩「明天」
      m = t.match(/^\/task\s+([\s\S]+)$/i);
      if (m) return { kind: "toWorker", text: m[1].trim() };
      // ④ `> 正文` 快捷别名（沿用旧写法）
      m = t.match(/^>\s*([\s\S]+)$/);
      if (m) return { kind: "toWorker", text: m[1].trim() };
      return null;
    },
  },
  {
    id: "task.reply",
    section: "task",
    zh: "#<编号> 正文",
    slash: "/reply <编号> 正文",
    cli: 'wemind task-reply <编号> "正文" [<key|label>] [--from <编号>] [--expects-reply] [--request-id <id>] [--json]',
    brief: "给指定编号的任务回话；无前缀消息看当前收件人（没设才走大脑）",
    variants: ["#<编号> <正文>", "＃<编号>：<正文>", "/reply <编号> <正文>"],
    match: (t) => {
      const m = t.match(/^(?:[#＃](\d+)[\s：]+|\/reply\s+(\d+)\s+)([\s\S]+)$/i);
      if (!m) return null;
      // `#1 号文件在哪` 说的是「1 号文件」，不是给 1 号任务回话 —— 数字后面紧跟「号」时按普通消息处理。
      if (m[1] !== undefined && m[3].startsWith("号")) return null;
      return { kind: "reply", id: Number(m[1] ?? m[2]), text: m[3].trim() };
    },
  },
  {
    id: "task.recipient",
    section: "task",
    zh: "#<编号>、发给任务 <编号>",
    slash: "/task-focus <编号>",
    brief: "把某条任务设为收件人：之后的文字、图片、文件都交给它",
    variants: [
      "#<编号>",
      "＃<编号>",
      "发给任务 <编号>",
      "/task-focus <编号>",
      "／task-focus <编号>",
    ],
    match: (t) => {
      const m = t.match(/^(?:[#＃](\d+)|发给任务\s*(\d+)|[/／]\s*task-focus\s+(\d+))\s*$/i);
      return m ? { kind: "recipient", id: Number(m[1] ?? m[2] ?? m[3]) } : null;
    },
  },
  {
    id: "task.defaultRecipient",
    section: "task",
    zh: "默认收件人、默认收件人 <编号>、默认收件人 大脑",
    slash: "/to [<编号>|brain]",
    brief: "设/查常驻收件人：不超时，直到「默认收件人 大脑」；不带编号 = 看现在交给谁",
    variants: [
      "默认收件人",
      "默认收件人 <编号>",
      "默认收件人 大脑",
      "默认收件人 回大脑",
      "/to",
      "/to <编号>",
      "/to brain",
    ],
    match: (t) => {
      const s = foldWidth(t).trim();
      const m = s.match(/^(?:默认收件人|\/to)(?:\s+(.+))?$/i);
      if (!m) return null;
      if (!m[1]) return { kind: "defaultRecipient" };
      const arg = m[1].trim();
      if (/^(?:大脑|回大脑|brain)$/i.test(arg)) return { kind: "defaultRecipient", off: true };
      // 只认编号：写成别的（`默认收件人 worker`）当普通消息，别让人以为设成功了。
      const id = arg.match(/^#?(\d+)$/);
      return id ? { kind: "defaultRecipient", id: Number(id[1]) } : null;
    },
  },
  {
    id: "task.list",
    section: "task",
    zh: "任务列表",
    slash: "/tasks",
    cli: "wemind task-list [<key|label>] [--json] [--limit N]",
    brief: "列出所有任务：编号、状态、最近结果、agent、轮次、时长",
    variants: ["任务列表", "任务清单", "列出任务", "/tasks", "/task"],
    match: (t) => (/^(?:任务列表|任务清单|列出任务|\/tasks?)$/i.test(t) ? { kind: "tasks" } : null),
  },
  {
    id: "task.result",
    section: "task",
    zh: "最近结果 <编号>",
    slash: "/latest <编号>",
    cli: "wemind task-show <编号> [<key|label>] [--full]",
    brief: "看某条任务的完整最近结果（任务列表里被压成 80 字摘要的那段）",
    variants: ["最近结果 3", "最近结果 #3", "任务结果 3", "结果 #3", "/latest 3"],
    match: (t) => {
      const m = foldWidth(t)
        .trim()
        .match(/^(?:最近结果|任务结果|结果|\/latest)\s*#?\s*(\d+)$/i);
      return m ? { kind: "taskResult", id: Number(m[1]) } : null;
    },
  },
  {
    id: "task.resumeAll",
    section: "task",
    zh: "全部继续",
    slash: "/resume all",
    cli: "wemind task-resume-all [<key|label>]",
    brief: "把「待继续」的任务全部恢复运行（并行）",
    variants: ["全部继续", "继续全部", "全部接着跑", "/resume all", "/resume 全部"],
    match: (t) =>
      /^(?:全部继续|继续全部|全部接着跑|\/resume\s+(?:all|全部))$/i.test(t)
        ? { kind: "resumeAll" }
        : null,
  },
  {
    id: "task.stop",
    section: "task",
    zh: "停止任务 [编号…]、全部停止",
    slash: "/stop [编号…|全部]",
    cli: "wemind task-stop [编号…|全部] [<key|label>] [--json]",
    brief:
      "停止任务：叫停这一轮（中止本轮信号 → 发 `session/cancel`；不重建进程、不删记录、会话保留，当刻就判停），停下后直接发消息就能接着干。不带编号=停当前收件人（没收件人就是大脑）",
    variants: [
      "停止任务",
      "停止任务 <编号>",
      "停止任务 1,3",
      "停止任务 1 3",
      "停止任务 2-5",
      "停止任务 1,3-5",
      "停止 <编号>",
      "停止 #<编号>",
      "停止<编号>",
      "/stop",
      "/stop <编号>",
      "/stop 1,3",
      "停止全部任务",
      "全部停止",
      "/stop all",
      "/stop 全部",
    ],
    match: (t) => {
      const s = foldWidth(t).trim();
      if (/^(?:停止全部任务|全部停止|\/stop\s+(?:all|全部))$/i.test(s))
        return { kind: "stop", id: "all" };
      const one = s.match(/^(?:停止任务|\/stop)(?:\s*#?\s*(\d+))?$/i);
      // 不带编号：`/stop`、`停止任务` = 「停当前收件人，没收件人就是大脑」（见 fast-lane）；
      // 裸 `停止/停下/中断` 不在这里，它归大脑那一轮（brain.stopTurn）。
      if (one) return one[1] ? { kind: "stop", id: Number(one[1]) } : { kind: "stop", bare: true };
      const byTag = s.match(/^(?:停止任务|\/stop)\s+(.+)$/i);
      if (byTag) {
        const ids = parseTaskIdList(byTag[1]);
        if (ids) return { kind: "stop", ids };
        return null;
      }
      // 裸「停止/停下/中断」归大脑那一轮（brain.stopTurn）；带编号的 `停止 3` / `停止 #3` / `停止3` 才是停后台任务。
      const bare = s.match(/^(?:停止|停下|中断)\s*#?\s*(\d+)$/);
      return bare ? { kind: "stop", id: Number(bare[1]) } : null;
    },
  },
  {
    id: "task.restore",
    section: "task",
    zh: "恢复任务 <编号|关键词>",
    slash: "/task-restore <编号|关键词>",
    cli: "wemind task-restore <编号|关键词> [<key|label>]",
    brief:
      "恢复已结束的任务：带编号直接接回原会话（状态变为「等你回复」，不自动运行）；带关键词或不带编号只列出候选",
    variants: [
      "恢复任务 <编号>",
      "恢复任务 #<编号>",
      "恢复任务 <关键词>",
      "恢复任务",
      "/task-restore <编号|关键词>",
    ],
    match: (t) => {
      const s = foldWidth(t).trim();
      const m = s.match(/^(?:恢复任务|\/task-restore)(?:\s+([\s\S]+))?$/i);
      if (!m) return null;
      const arg = (m[1] ?? "").trim();
      if (!arg) return { kind: "restore" };
      const id = arg.match(/^#?\s*(\d+)$/);
      if (id) return { kind: "restore", id: Number(id[1]) };
      return { kind: "restore", query: arg };
    },
  },
  {
    id: "task.computerContinue",
    section: "task",
    zh: "电脑继续 <编号>",
    slash: "/computer-continue <编号>",
    cli: "wemind task-computer-continue <编号> [<key|label>]",
    brief:
      "把任务交回电脑上的 Agent 接着做：暂停当前这一轮并保留记录，回复在电脑上恢复该会话的命令；状态变为「待电脑继续」，微信不再自动恢复它，之后可用 wemind_task_handoff 交回来",
    variants: [
      "电脑继续 <编号>",
      "电脑继续 #<编号>",
      "电脑继续<编号>",
      "/computer-continue <编号>",
    ],
    match: (t) => {
      const m = foldWidth(t)
        .trim()
        .match(/^(?:电脑继续|\/computer-continue)\s*#?\s*(\d+)$/i);
      return m ? { kind: "computerContinue", id: Number(m[1]) } : null;
    },
  },
  {
    id: "task.end",
    section: "task",
    zh: "结束任务 [编号…]、全部结束",
    slash: "/task-end [编号…|全部]",
    cli: "wemind task-end [编号…|全部] [<key|label>] [--json]",
    brief:
      "结束任务：跑着的杀掉并删掉记录（连「待继续」的一起清）；只想停这一轮、留着记录接着用，发「停止任务」",
    variants: [
      "结束任务",
      "结束任务 <编号>",
      "结束任务 1,3",
      "结束任务 1 3",
      "结束任务 2-5",
      "结束任务 1,3-5",
      "/task-end",
      "/task-end <编号>",
      "/task-end 1,3",
      "结束全部任务",
      "全部结束",
      "结束所有任务",
      "/task-end all",
      "/task-end 全部",
    ],
    match: (t) => {
      const s = foldWidth(t).trim();
      if (/^(?:结束全部任务|全部结束|结束所有任务|\/task-end\s+(?:all|全部))$/i.test(s))
        return { kind: "end", id: "all" };
      const one = s.match(/^(?:结束任务|\/task-end)(?:\s*#?\s*(\d+))?$/i);
      if (one) return one[1] ? { kind: "end", id: Number(one[1]) } : { kind: "end" };
      const rest = s.match(/^(?:结束任务|\/task-end)\s+(.+)$/i);
      const ids = rest ? parseTaskIdList(rest[1]) : null;
      return ids ? { kind: "end", ids } : null;
    },
  },
];
