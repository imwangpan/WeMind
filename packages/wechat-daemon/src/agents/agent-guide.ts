import { agentsDir } from "./agent-registry.js";
import { AGENT_DEFINITION_SCHEMA_VERSION } from "./agent-definition.js";

/**
 * `wemind agent guide`：给「刚装好、还没接上」的 Agent 看的自助接入指南。
 *
 * 为什么要有：接入知识原先只活在仓库文档里，而新 Agent 手里只有 `wemind` 命令。
 * 这里把顺序、命令、探针推不出的字段和失败对照表放在一条命令的输出里，
 * 用户只要把一句话（或 `agent guide`）发给 Agent，它就能自己走完。
 *
 * 所有示例命令都带 `cli` 前缀：源码运行与全局安装的调用方式不同，写死 `wemind` 第一步就断。
 */
export function agentGuideText(cli: string = "wemind"): string {
  const dir = agentsDir();
  const guideCmd = `${cli} agent guide`;
  const lines = [
    "WeMind Agent 自助接入指南",
    `（定义规格版本 schemaVersion ${AGENT_DEFINITION_SCHEMA_VERSION}；定义目录 ${dir}）`,
    "",
    "目标：把你（当前这个 Agent）接成这台机器上 WeMind 的大脑，并验证到能正常对话。",
    "边界：不改 WeMind 的仓库和源码，只加一份定义 JSON。是否切换大脑由用户拍板。",
    "",
    "## 第 0 步 看现状",
    `  ${cli} list`,
    "  确认：daemon 在跑（有账号显示 running）、有哪些账号、默认账号是哪个。",
    "  命令里没写账号时，`list` 与 `brain show` 用的是默认账号；多账号时每个命令都可以补 <key|label> 指定。",
    "  已连上控制 MCP 的话，下面几步的只读版是 `wemind_agent_guide` / `wemind_agent_spec` /",
    "  `wemind_agent_list` / `wemind_agent_check`，不用去猜 HTTP 路由。",
    "  真要调本机 HTTP 接口：`GET /api/v1` 就是路由目录（带 ui.json 里的 token），别再靠猜路径。",
    "",
    "## 第 1 步 读字段契约",
    `  ${cli} agent spec --json   # 机器读；不带 --json 是人读版`,
    "  这是唯一事实来源：字段名、必填、探针能不能推断、未知字段整份拒绝。",
    "  不要凭记忆猜字段名：拼错一个字母整份定义都会被拒。",
    "",
    "## 第 2 步 探测入口，拿草稿",
    `  ${cli} agent probe <你的可执行文件或命令> --args <进入 ACP 的参数> --draft`,
    "  例：`oi rpc` → --args '[\"rpc\"]'；Windows 的 .cmd/.bat 自动经 shell，无扩展名的 wrapper 才加 --shell。",
    "  草稿包含协议层结论：loadSession、images、sessionModes、contextKept、回放帧、首帧。",
    "  --deep 才会发真实 prompt，会花钱，也可能写进你自己的会话历史；先不要加。",
    "",
    "## 第 3 步 补探针推不出的字段",
    "  常见几项（完整字段看 `agent spec`）：",
    "  - realHome：你的配置/凭据根目录（探针猜不出，必须手填）",
    "  - mcpFormat / mcpConfigFile：MCP 怎么投递（JSON 写法与配置文件路径）",
    "  - sessionMode：免审批模式（微信里没人能点「允许」，不声明就卡在第一句话）",
    "  - requiresBins / inheritDirs / notes：依赖、要继承的目录、给后来人的说明",
    "  拿不准的字段先留空，别写猜的值：unknown 字段与非法组合都会被 `check --schema` 拒绝。",
    "",
    "## 第 4 步 安装，再做两步校验",
    `  写到 ${dir}/<你的名字>.json（文件名必须与 name 完全一致）`,
    `  或 ${cli} agent add <包目录|package.json|定义.json>`,
    `  ${cli} agent check <name|文件.json> --schema   # 只校验数据面，不起进程`,
    `  ${cli} agent check <name|文件.json>            # 真实握手：起进程 + initialize + session/new`,
    "  两步都过才继续。--schema 挡「写错」，check 挡「写了但不通」。",
    "",
    "## 第 5 步 一条命令验到底",
    `  ${cli} agent verify <name>`,
    "  依次做：定义有效 → 真机握手 → 派一个「只回复 OK」的真实任务 → 从 daemon.log 核对四行日志",
    "  （spawn → initialized → session/new ok → prompt ok）。",
    "  全程绿灯、且用户明确要求切换时，才执行：",
    `  ${cli} agent verify <name> --switch`,
    "  没有 --switch 就不会切；不要替用户自动切换。--deep 会多发一条真实 prompt（花钱）。",
    "",
    "## 失败对照表",
    "  - 未知字段 / 文件名与 name 不一致 → 按报错改名或删字段，重跑 --schema",
    "  - initialize 超时或退出 → 检查 --args 是否是「进入 ACP」的那组参数；必要时 --shell",
    "  - 握手过了、第一句话卡住 → 多半缺 sessionMode（免审批）或 MCP 投递方式不对",
    "  - 任务通道失败 → 看 agent verify 第 3/4 步的报错与 daemon.log；进程起不来先看 bin/args",
    "  - 上下文保持显示「未确认」→ 不是失败（探针只报稳的结论），可以先继续",
    "",
    "## 完成后回用户的话",
    "  报告三件事：切的是哪个账号（verify --switch 会打印）、verify 结果、managed 下还缺什么。",
    "  把会话/登录凭据在哪、还缺什么写进定义的 notes，别只留在你的上下文里。",
    "",
    "## 发给 Agent 的一句话",
    `  ${agentGuideMessage(cli)}`,
    "",
    `本指南随 CLI 版本发布；想看最新流程重跑 \`${guideCmd}\`。`,
  ];
  return lines.join("\n");
}

/** 用户可以直接复制发给 Agent 的那句话（`agent guide --message` 只输出它）。 */
export function agentGuideMessage(cli: string = "wemind"): string {
  return [
    "本机装了 WeMind。",
    `运行 \`${cli} agent guide\`，按里面的步骤把你自己接成 WeMind 的大脑，不要改 WeMind 源码；`,
    "接完把 verify 结果和切的是哪个账号告诉我。",
  ].join("");
}

/** `agent guide --json`：同一份内容的结构化版本，便于 Agent 直接取命令与字段。 */
export function agentGuideJson(cli: string = "wemind"): Record<string, unknown> {
  return {
    schemaVersion: AGENT_DEFINITION_SCHEMA_VERSION,
    definitionDir: agentsDir(),
    cli,
    message: agentGuideMessage(cli),
    commands: {
      list: `${cli} list`,
      spec: `${cli} agent spec --json`,
      probe: `${cli} agent probe <bin> --args <进入 ACP 的参数> --draft`,
      checkSchema: `${cli} agent check <name|文件.json> --schema`,
      check: `${cli} agent check <name|文件.json>`,
      verify: `${cli} agent verify <name>`,
      verifySwitch: `${cli} agent verify <name> --switch`,
    },
    steps: [
      { id: 0, title: "看现状", detail: "确认 daemon、账号与默认账号" },
      { id: 1, title: "读字段契约", detail: "agent spec 是唯一事实来源，未知字段整份拒绝" },
      { id: 2, title: "探测入口拿草稿", detail: "probe --draft；--deep 才发真实 prompt" },
      {
        id: 3,
        title: "补探针推不出的字段",
        detail: "realHome、mcpFormat/mcpConfigFile、sessionMode、requiresBins、inheritDirs、notes",
      },
      {
        id: 4,
        title: "安装并两步校验",
        detail: "写定义目录或 agent add；check --schema 后再 check",
      },
      {
        id: 5,
        title: "一条命令验到底",
        detail: "agent verify；用户明确要求时才加 --switch",
      },
    ],
    reportToUser: ["切的是哪个账号", "verify 结果", "managed 下还缺什么"],
  };
}
