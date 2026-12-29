import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, it, expect } from "vitest";

import {
  COMMAND_SPECS,
  OWNER_ONLY_KINDS,
  TASK_COMMAND_SPECS,
  isOwnerOnly,
  parseChatCommand,
  parseTaskCommand,
  renderHelp,
} from "./chat-commands.js";
import { resetAgentRegistryCache } from "../agents/agent-registry.js";

describe("会话指令", () => {
  it("新会话：裸 / 带名字 / 旧中文别名等价", () => {
    expect(parseChatCommand("新会话")).toEqual({ kind: "new" });
    expect(parseChatCommand("新会话 项目A")).toEqual({ kind: "new", name: "项目A" });
    expect(parseChatCommand("/new")).toEqual({ kind: "new" });
    expect(parseChatCommand("/new 项目A")).toEqual({ kind: "new", name: "项目A" });
    expect(parseChatCommand("重置")).toEqual({ kind: "new" });
    expect(parseChatCommand("清空上下文")).toEqual({ kind: "new" });
  });

  it("会话列表：分页三种写法", () => {
    expect(parseChatCommand("会话列表")).toEqual({ kind: "sessions" });
    expect(parseChatCommand("会话列表 2")).toEqual({ kind: "sessions", page: 2 });
    expect(parseChatCommand("会话列表 第2页")).toEqual({ kind: "sessions", page: 2 });
    expect(parseChatCommand("/sessions")).toEqual({ kind: "sessions" });
    expect(parseChatCommand("/sessions 3")).toEqual({ kind: "sessions", page: 3 });
  });

  it("恢复 / 重命名 / 删除：序号、名字、id 前缀都能当引用", () => {
    expect(parseChatCommand("恢复会话 3")).toEqual({ kind: "resume", ref: "3" });
    expect(parseChatCommand("恢复会话 项目A")).toEqual({ kind: "resume", ref: "项目A" });
    expect(parseChatCommand("/resume ses_ab1")).toEqual({ kind: "resume", ref: "ses_ab1" });
    expect(parseChatCommand("重命名会话 3 项目B")).toEqual({
      kind: "rename",
      ref: "3",
      name: "项目B",
    });
    expect(parseChatCommand("/rename 项目A 项目B")).toEqual({
      kind: "rename",
      ref: "项目A",
      name: "项目B",
    });
    // 旧名字带空格：引号（ASCII / 中文 / 「」）括起来，才能和后面的新名字分开
    expect(parseChatCommand('重命名会话 "我的 周报" 新的 周报')).toEqual({
      kind: "rename",
      ref: "我的 周报",
      name: "新的 周报",
    });
    expect(parseChatCommand("重命名会话 “我的 周报” 新的 周报")).toEqual({
      kind: "rename",
      ref: "我的 周报",
      name: "新的 周报",
    });
    expect(parseChatCommand("重命名会话 「我的 周报」 新的 周报")).toEqual({
      kind: "rename",
      ref: "我的 周报",
      name: "新的 周报",
    });
    expect(parseChatCommand("删除会话 3")).toEqual({ kind: "delete", ref: "3" });
    expect(parseChatCommand("/delete 旧会话")).toEqual({ kind: "delete", ref: "旧会话" });
  });

  it("恢复会话带空格的旧名字（引用取整串）", () => {
    expect(parseChatCommand("恢复会话 项目 A 的会话")).toEqual({
      kind: "resume",
      ref: "项目 A 的会话",
    });
  });
});

describe("大脑指令", () => {
  it("/ai 家族与中文等价，无参 = 看当前", () => {
    expect(parseChatCommand("/ai")).toEqual({ kind: "ai" });
    expect(parseChatCommand("AI")).toEqual({ kind: "ai" });
    expect(parseChatCommand("AI 列表")).toEqual({ kind: "ai" });
    expect(parseChatCommand("切换大脑")).toEqual({ kind: "brain" });
    expect(parseChatCommand("切换大脑 opencode")).toEqual({ kind: "brain", target: "opencode" });
    // 手机上带冒号（全角/半角、有无空格）都当参数，不是随便聊
    expect(parseChatCommand("切换大脑：pi")).toEqual({ kind: "brain", target: "pi" });
    expect(parseChatCommand("切换大脑: pi")).toEqual({ kind: "brain", target: "pi" });
    expect(parseChatCommand("切换大脑:pi")).toEqual({ kind: "brain", target: "pi" });
    expect(parseChatCommand("切换大脑：pi ）")).toBeNull(); // 句子里带别的字符不接
    expect(parseChatCommand("切换大脑：")).toEqual({ kind: "brain" });
    expect(parseChatCommand("切换大脑的想法")).toBeNull(); // 句子不是指令
    expect(parseChatCommand("/brain deepseek")).toEqual({ kind: "brain", target: "deepseek" });
    expect(parseChatCommand("/ai brain auto")).toEqual({ kind: "brain", target: "auto" });
    expect(parseChatCommand("AI 大脑 opencode")).toEqual({ kind: "brain", target: "opencode" });
  });

  it("停止：中断本轮，不是结束会话", () => {
    for (const t of ["停止", "停下", "中断"])
      expect(parseChatCommand(t)).toEqual({ kind: "stopTurn" });
    expect(parseChatCommand("/stop")).toBeNull(); // `/stop` 是「停止任务」，不能被裸停止抢走
    expect(parseChatCommand("停止一下")).toBeNull(); // 句子不是指令
    expect(parseChatCommand("停止任务")).toBeNull(); // 带「任务」两个字的是后台任务停那一轮
  });

  it("任务大脑：不与「切换大脑」互串", () => {
    expect(parseChatCommand("切换任务大脑")).toEqual({ kind: "workerBrain" });
    expect(parseChatCommand("切换任务大脑 opencode")).toEqual({
      kind: "workerBrain",
      target: "opencode",
    });
    expect(parseChatCommand("切换任务大脑：kiro")).toEqual({
      kind: "workerBrain",
      target: "kiro",
    });
    expect(parseChatCommand("任务大脑：kiro")).toEqual({ kind: "workerBrain", target: "kiro" });
    expect(parseChatCommand("/worker kiro")).toEqual({ kind: "workerBrain", target: "kiro" });
    expect(parseChatCommand("/ai task kiro")).toEqual({ kind: "workerBrain", target: "kiro" });
  });

  it("交接 / 帮助", () => {
    expect(parseChatCommand("交接")).toEqual({ kind: "handoff" });
    expect(parseChatCommand("/handoff")).toEqual({ kind: "handoff" });
    expect(parseChatCommand("帮助")).toEqual({ kind: "help" });
    expect(parseChatCommand("/help")).toEqual({ kind: "help" });
  });

  it("允许敏感文件：默认 / 带分钟 / 斜杠写法；带疑问词仍是普通消息", () => {
    expect(parseChatCommand("允许敏感文件")).toEqual({ kind: "allowSensitive" });
    expect(parseChatCommand("允许发送敏感文件 5")).toEqual({ kind: "allowSensitive", minutes: 5 });
    expect(parseChatCommand("允许敏感文件5分钟")).toEqual({ kind: "allowSensitive", minutes: 5 });
    expect(parseChatCommand("/allow-sensitive 30")).toEqual({
      kind: "allowSensitive",
      minutes: 30,
    });
    expect(parseChatCommand("允许敏感文件吗")).toBeNull();
  });

  it("owner-only 判定与指令表一致", () => {
    expect(isOwnerOnly({ kind: "brain" })).toBe(true);
    expect(isOwnerOnly({ kind: "handoff" })).toBe(true);
    expect(isOwnerOnly({ kind: "new" })).toBe(false);
    for (const s of COMMAND_SPECS) {
      const sample = s.match(
        // 用一个必定命中的样例跑一遍，确认表里标的 ownerOnly 与集合一致
        [
          "mcp",
          "加载 x",
          "卸载 x",
          "新会话",
          "会话列表",
          "恢复会话 1",
          "重命名会话 1 x",
          "删除会话 1",
          "大脑",
          "上下文",
          "停止",
          "AI",
          "切换大脑",
          "切换任务大脑",
          "交接",
          "允许敏感文件",
          "工作区",
          "设置工作区 /tmp/project",
          "重置工作区",
          "微信配置 查看 qoder",
          "帮助",
          "回到大脑",
        ][COMMAND_SPECS.indexOf(s)],
      );
      expect(sample).not.toBeNull();
      expect(!!s.ownerOnly).toBe(OWNER_ONLY_KINDS.has(sample!.kind));
    }
  });

  it("回到大脑：退出收件人模式（别名 + 斜杠）", () => {
    expect(parseChatCommand("回到大脑")).toEqual({ kind: "toBrain" });
    expect(parseChatCommand("返回大脑")).toEqual({ kind: "toBrain" });
    expect(parseChatCommand("退出收件人")).toEqual({ kind: "toBrain" });
    expect(parseChatCommand("/to-brain")).toEqual({ kind: "toBrain" });
    expect(parseChatCommand("/toBrain")).toEqual({ kind: "toBrain" });
  });
});

describe("MCP 指令（原样保留）", () => {
  it("列出 / 加载 / 卸载", () => {
    expect(parseChatCommand("mcp")).toEqual({ kind: "list" });
    expect(parseChatCommand("/mcp")).toEqual({ kind: "list" });
    expect(parseChatCommand("加载 foo")).toEqual({ kind: "add", name: "foo" });
    expect(parseChatCommand("卸载 foo")).toEqual({ kind: "remove", name: "foo" });
  });
});

describe("任务指令", () => {
  it("任务结果：认编号，不认无编号的裸词（避免把聊天里的「结果」吞掉）", () => {
    expect(parseTaskCommand("最近结果 3")).toEqual({ kind: "taskResult", id: 3 });
    expect(parseTaskCommand("最近结果#3")).toEqual({ kind: "taskResult", id: 3 });
    expect(parseTaskCommand("任务结果 3")).toEqual({ kind: "taskResult", id: 3 });
    expect(parseTaskCommand("结果 #12")).toEqual({ kind: "taskResult", id: 12 });
    expect(parseTaskCommand("/latest 5")).toEqual({ kind: "taskResult", id: 5 });
    // 全角数字同样生效
    expect(parseTaskCommand("最近结果 ３")).toEqual({ kind: "taskResult", id: 3 });
    // 无编号 / 带正文 → 普通消息（不抢「结果怎么样」这类聊天）
    expect(parseTaskCommand("最近结果")).toBeNull();
    expect(parseTaskCommand("任务结果")).toBeNull();
    expect(parseTaskCommand("结果 3 改成什么了")).toBeNull();
    // `/task` 是旧有的「任务列表」别名，不能被新指令抢走；`/task 3` 仍归派活（回归护栏）
    expect(parseTaskCommand("/task")).toEqual({ kind: "tasks" });
    expect(parseTaskCommand("任务详情 3")).toBeNull(); // 「详情」已弃用，按普通消息交给大脑
  });

  it("任务指令", () => {
    expect(parseTaskCommand("任务")).toEqual({ kind: "overview" });
    expect(parseTaskCommand("当前任务")).toEqual({ kind: "overview" });
  });

  it("大脑：只认整句，带内容的仍是普通消息 / 逃逸", () => {
    expect(parseChatCommand("大脑")).toEqual({ kind: "brainOverview" });
    expect(parseChatCommand("当前大脑")).toEqual({ kind: "brainOverview" });
    // 这两个不是「问当前大脑」：一个在聊天里问原理，一个是给大脑回话的逃逸前缀
    expect(parseChatCommand("大脑的工作原理是什么")).toBeNull();
    expect(parseChatCommand("大脑：帮我看一下")).toBeNull();
  });

  it("任务：只有裸「任务」才是总览，带正文仍走派发", () => {
    expect(parseTaskCommand("任务：写个脚本")).toEqual({ kind: "toWorker", text: "写个脚本" });
    expect(parseTaskCommand("任务很重要")).toBeNull();
    expect(parseTaskCommand("任务列表")).toEqual({ kind: "tasks" });
  });

  it("派发：冒号形式 + > 别名（沿用旧写法）", () => {
    expect(parseTaskCommand("任务：写个脚本")).toEqual({ kind: "toWorker", text: "写个脚本" });
    expect(parseTaskCommand("task: do it")).toEqual({ kind: "toWorker", text: "do it" });
    expect(parseTaskCommand("> 继续干")).toEqual({ kind: "toWorker", text: "继续干" });
  });

  it("指定 agent：冒号前必须是已知 agent 名", () => {
    expect(parseTaskCommand("任务 kiro：写个脚本")).toEqual({
      kind: "toWorker",
      text: "写个脚本",
      agentToken: "kiro",
    });
    expect(parseTaskCommand("任务 auto:跑测试")).toEqual({
      kind: "toWorker",
      text: "跑测试",
      agentToken: "auto",
    });
    expect(parseTaskCommand("/task opencode 修一下构建")).toEqual({
      kind: "toWorker",
      text: "修一下构建",
      agentToken: "opencode",
    });
  });

  it("本机定义与坏定义都能被接住（坏定义交给控制层回可读错误）", () => {
    const prev = process.env.WEMIND_AGENTS_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-chat-agent-"));
    process.env.WEMIND_AGENTS_DIR = dir;
    resetAgentRegistryCache();
    try {
      fs.writeFileSync(
        path.join(dir, "test-agent.json"),
        JSON.stringify({ schemaVersion: 1, name: "test-agent", bin: "test", args: [] }),
        "utf-8",
      );
      fs.writeFileSync(path.join(dir, "bad-agent.json"), "{ nope", "utf-8");
      expect(parseTaskCommand("任务 test-agent：跑测试")).toMatchObject({
        kind: "toWorker",
        agentToken: "test-agent",
      });
      expect(parseTaskCommand("任务 bad-agent：跑测试")).toMatchObject({
        kind: "toWorker",
        agentToken: "bad-agent",
      });
    } finally {
      if (prev === undefined) delete process.env.WEMIND_AGENTS_DIR;
      else process.env.WEMIND_AGENTS_DIR = prev;
      resetAgentRegistryCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("★ 冒号前不是 agent 名 → 整串都是正文（不能误判成指定 agent）", () => {
    expect(parseTaskCommand("任务 明天：去买菜")).toEqual({
      kind: "toWorker",
      text: "明天：去买菜",
    });
    expect(parseTaskCommand("> nav: 去某地")).toEqual({ kind: "toWorker", text: "nav: 去某地" });
    expect(parseTaskCommand("/task 明天 去买菜")).toEqual({
      kind: "toWorker",
      text: "明天 去买菜",
    });
  });

  it("编号寻址：只认纯数字的 # / /reply（半角全角、空格或全角冒号都收）", () => {
    expect(parseTaskCommand("#2 改成用 vitest")).toEqual({
      kind: "reply",
      id: 2,
      text: "改成用 vitest",
    });
    expect(parseTaskCommand("＃2 改成用 vitest")).toEqual({
      kind: "reply",
      id: 2,
      text: "改成用 vitest",
    });
    expect(parseTaskCommand("/reply 3 继续")).toEqual({ kind: "reply", id: 3, text: "继续" });
    // 编号与正文之间允许全角冒号（手机中文键盘顺手），半角冒号留给时间（#1:30 开会）
    expect(parseTaskCommand("#2：改成用 vitest")).toEqual({
      kind: "reply",
      id: 2,
      text: "改成用 vitest",
    });
    expect(parseTaskCommand("＃2：继续")).toEqual({ kind: "reply", id: 2, text: "继续" });
    expect(parseTaskCommand("#1:30 开会")).toBeNull();
    expect(parseTaskCommand("#abc 你好")).toBeNull();
    expect(parseTaskCommand("# 你好")).toBeNull();
    // 「1 号文件」不是给 1 号任务回话
    expect(parseTaskCommand("#1 号文件在哪")).toBeNull();
  });

  it("任务列表 / 结束任务（含编号与全部）", () => {
    expect(parseTaskCommand("任务列表")).toEqual({ kind: "tasks" });
    expect(parseTaskCommand("/tasks")).toEqual({ kind: "tasks" });
    expect(parseTaskCommand("结束任务")).toEqual({ kind: "end" });
    expect(parseTaskCommand("结束任务 2")).toEqual({ kind: "end", id: 2 });
    expect(parseTaskCommand("结束全部任务")).toEqual({ kind: "end", id: "all" });
    expect(parseTaskCommand("全部结束")).toEqual({ kind: "end", id: "all" });
    expect(parseTaskCommand("结束所有任务")).toEqual({ kind: "end", id: "all" });
    expect(parseTaskCommand("/task-end")).toEqual({ kind: "end" });
    expect(parseTaskCommand("/task-end 3")).toEqual({ kind: "end", id: 3 });
    expect(parseTaskCommand("/task-end all")).toEqual({ kind: "end", id: "all" });
  });

  it("恢复已结束任务：按编号直接恢复，其余当关键词列候选", () => {
    expect(parseTaskCommand("恢复任务")).toEqual({ kind: "restore" });
    expect(parseTaskCommand("恢复任务 12")).toEqual({ kind: "restore", id: 12 });
    expect(parseTaskCommand("恢复任务 #12")).toEqual({ kind: "restore", id: 12 });
    expect(parseTaskCommand("恢复任务 登录")).toEqual({ kind: "restore", query: "登录" });
    expect(parseTaskCommand("/task-restore 12")).toEqual({ kind: "restore", id: 12 });
    expect(parseTaskCommand("/task-restore 支付 回调")).toEqual({
      kind: "restore",
      query: "支付 回调",
    });
    // 单独 `#12` 不归恢复，仍走原来的收件人逻辑
    expect(parseTaskCommand("#12")).toEqual({ kind: "recipient", id: 12 });
    expect(parseTaskCommand("恢复任务 1 2")).toEqual({ kind: "restore", query: "1 2" });
  });

  it("停止任务：只停这一轮（/stop 家族，支持 #编号）", () => {
    // 不带编号的 `停止任务` / `/stop` = 停当前收件人（没收件人就停大脑），见快车道分流
    expect(parseTaskCommand("停止任务")).toEqual({ kind: "stop", bare: true });
    expect(parseTaskCommand("停止任务 2")).toEqual({ kind: "stop", id: 2 });
    expect(parseTaskCommand("停止任务 #2")).toEqual({ kind: "stop", id: 2 });
    // 裸「停止」归大脑那一轮；带编号才是停后台任务（否则 `停止 #53` 只能交给大脑解释）
    expect(parseTaskCommand("停止 2")).toEqual({ kind: "stop", id: 2 });
    expect(parseTaskCommand("停止 #53")).toEqual({ kind: "stop", id: 53 });
    expect(parseTaskCommand("停止53")).toEqual({ kind: "stop", id: 53 });
    expect(parseTaskCommand("停止")).toBeNull();
    expect(parseTaskCommand("/stop")).toEqual({ kind: "stop", bare: true });
    expect(parseTaskCommand("/stop 3")).toEqual({ kind: "stop", id: 3 });
    expect(parseTaskCommand("/stop #3")).toEqual({ kind: "stop", id: 3 });
    expect(parseTaskCommand("停止全部任务")).toEqual({ kind: "stop", id: "all" });
    expect(parseTaskCommand("全部停止")).toEqual({ kind: "stop", id: "all" });
    expect(parseTaskCommand("/stop all")).toEqual({ kind: "stop", id: "all" });
  });

  it("停止任务时，`停止`（不带编号）与 `/stop` 都归任务层，裸「停止」归大脑", () => {
    // 容易混的三条：裸「停止」= 停大脑那一轮；`停止 53` = 停后台任务 #53；`/stop` = 停当前收件人。
    expect(parseTaskCommand("停止")).toBeNull();
    expect(parseTaskCommand("停止 53")).toEqual({ kind: "stop", id: 53 });
    expect(parseTaskCommand("/stop")).toEqual({ kind: "stop", bare: true });
  });

  it("结束多个任务：逗号/空格/区间，全角半角都认", () => {
    expect(parseTaskCommand("结束任务 1,3")).toEqual({ kind: "end", ids: [1, 3] });
    expect(parseTaskCommand("结束任务 1 3")).toEqual({ kind: "end", ids: [1, 3] });
    expect(parseTaskCommand("结束任务 2-4")).toEqual({ kind: "end", ids: [2, 3, 4] });
    expect(parseTaskCommand("结束任务 1,3-4")).toEqual({ kind: "end", ids: [1, 3, 4] });
    expect(parseTaskCommand("结束任务 3,1,3")).toEqual({ kind: "end", ids: [1, 3] }); // 去重 + 排序
    expect(parseTaskCommand("/task-end 1,2")).toEqual({ kind: "end", ids: [1, 2] });
    // 全角：＃，、全角空格、－、全角数字
    expect(parseTaskCommand("停止任务 ＃１，３")).toEqual({ kind: "stop", ids: [1, 3] });
    expect(parseTaskCommand("结束任务 １　３")).toEqual({ kind: "end", ids: [1, 3] });
    expect(parseTaskCommand("结束任务 ２－４")).toEqual({ kind: "end", ids: [2, 3, 4] });
    // 解析不了就还是普通消息（交给大脑，不误吃）
    expect(parseTaskCommand("结束任务 1,x")).toBeNull();
    expect(parseTaskCommand("结束任务 未来")).toBeNull();
    expect(parseTaskCommand("停止任务 未来")).toBeNull();
  });

  it("全部继续：把「待继续」的任务一起拉起来", () => {
    expect(parseTaskCommand("全部继续")).toEqual({ kind: "resumeAll" });
    expect(parseTaskCommand("继续全部")).toEqual({ kind: "resumeAll" });
    expect(parseTaskCommand("/resume all")).toEqual({ kind: "resumeAll" });
    expect(parseTaskCommand("/resume 全部")).toEqual({ kind: "resumeAll" });
    expect(parseTaskCommand("继续")).toBeNull(); // 裸「继续」仍走 shouldResumeTask
  });

  it("收件人：裸 #N / 发给任务 N（无正文，与回话区分）", () => {
    expect(parseTaskCommand("#5")).toEqual({ kind: "recipient", id: 5 });
    expect(parseTaskCommand("＃5")).toEqual({ kind: "recipient", id: 5 });
    expect(parseTaskCommand("发给任务 5")).toEqual({ kind: "recipient", id: 5 });
    expect(parseTaskCommand("发给任务5")).toEqual({ kind: "recipient", id: 5 });
    // 帮助里渲染的斜杠写法必须真能解析（否则用户照抄会当成正文发给任务）
    expect(parseTaskCommand("/task-focus 5")).toEqual({ kind: "recipient", id: 5 });
    expect(parseTaskCommand("/TASK-FOCUS 5")).toEqual({ kind: "recipient", id: 5 });
    // 有正文仍然是「回话」，不受影响
    expect(parseTaskCommand("#5 继续")).toEqual({ kind: "reply", id: 5, text: "继续" });
    expect(parseTaskCommand("#5：继续")).toEqual({ kind: "reply", id: 5, text: "继续" });
    // 不是编号寻址的东西仍是普通消息
    expect(parseTaskCommand("#abc")).toBeNull();
    expect(parseTaskCommand("发给任务 abc")).toBeNull();
    expect(parseTaskCommand("发给任务")).toBeNull();
  });

  it("默认收件人：设常驻 / 查 / 回大脑", () => {
    expect(parseTaskCommand("默认收件人")).toEqual({ kind: "defaultRecipient" });
    expect(parseTaskCommand("默认收件人 #5")).toEqual({ kind: "defaultRecipient", id: 5 });
    expect(parseTaskCommand("默认收件人 5")).toEqual({ kind: "defaultRecipient", id: 5 });
    expect(parseTaskCommand("默认收件人 大脑")).toEqual({ kind: "defaultRecipient", off: true });
    // 帮助里渲染的斜杠写法必须真能解析
    expect(parseTaskCommand("/to")).toEqual({ kind: "defaultRecipient" });
    expect(parseTaskCommand("/to 5")).toEqual({ kind: "defaultRecipient", id: 5 });
    expect(parseTaskCommand("/to brain")).toEqual({ kind: "defaultRecipient", off: true });
    // 全角
    expect(parseTaskCommand("默认收件人 ＃５")).toEqual({ kind: "defaultRecipient", id: 5 });
    // 参数不对就还是普通消息（交给大脑，别让人以为设成功了）
    expect(parseTaskCommand("默认收件人 worker")).toBeNull();
    expect(parseTaskCommand("默认收件人选谁")).toBeNull();
  });

  it("全部子模式都在表里（帮助不会漏项）", () => {
    const ids = TASK_COMMAND_SPECS.map((s) => s.id);
    expect(ids).toEqual([
      "task.overview",
      "task.dispatch",
      "task.reply",
      "task.recipient",
      "task.defaultRecipient",
      "task.list",
      "task.result",
      "task.resumeAll",
      "task.stop",
      "task.restore",
      "task.computerContinue",
      "task.end",
    ]);
  });
});

describe("★ 负例：普通消息绝不能被当成指令", () => {
  const normal = [
    "你好",
    "帮我写个脚本",
    "mcp 是什么",
    "任务很重要",
    "任务 是啥意思",
    "帮助我写代码",
    "指令集是什么",
    "我对 AI 的看法",
    "AI 是什么",
    "新会话是什么意思",
    "会话列表怎么看",
    "切换大脑的想法",
    "恢复会话怎么用",
    "#1 号文件在哪",
  ];
  it("parseChatCommand 全部 null", () => {
    for (const t of normal) expect(parseChatCommand(t), t).toBeNull();
  });
  it("parseTaskCommand 全部 null", () => {
    for (const t of normal) expect(parseTaskCommand(t), t).toBeNull();
  });
});

describe("renderHelp：按角色裁剪", () => {
  it("owner 看得到切脑/交接，普通用户看不到", () => {
    const owner = renderHelp("owner");
    expect(owner).toContain("切换大脑");
    expect(owner).toContain("交接");
    expect(owner).toContain("新会话");
    expect(owner).toContain("任务");
    const user = renderHelp("user");
    expect(user).not.toContain("切换大脑 [agent");
    expect(user).not.toContain("生成当前会话摘要");
    expect(user).toContain("新会话");
    expect(user).toContain("仅登录者可用");
  });

  it("CLI 形态列 CLI 命令", () => {
    const cli = renderHelp("owner", "cli");
    expect(cli).toContain("wemind session resume <ref>");
    expect(cli).toContain("wemind task-list");
  });

  it("CLI 形态的会话/任务命令都标出可选的账号选择", () => {
    const cli = renderHelp("owner", "cli");
    for (const s of [
      "wemind session new [名字] [<key|label>]",
      "wemind session list [--page N] [<key|label>]",
      "wemind session resume <ref> [<key|label>]",
      "wemind session rename <ref> <名字> [<key|label>]",
      "wemind session delete <ref> [<key|label>]",
      'wemind task "正文" [--agent <名字>] [--cwd 目录] [<key|label>]',
      'wemind task-reply <编号> "正文" [<key|label>]',
      "wemind task-list [<key|label>]",
      "wemind task-stop [编号…|全部] [<key|label>]",
      "wemind task-restore <编号|关键词> [<key|label>]",
      "wemind task-end [编号…|全部] [<key|label>]",
    ])
      expect(cli).toContain(s);
  });
});

describe("文档列出的等价写法必须真能被认出来", () => {
  // 文档里的占位符换成能过校验的实参；表格据此罗列，写错一个字就会在这里失败。
  const fill = (variant: string) =>
    variant
      .replace(/<编号>/g, "3")
      .replace(/<页>/g, "2")
      .replace(/<名字>/g, "项目A")
      .replace(/<引用>/g, "2")
      .replace(/<分钟>/g, "5")
      .replace(/<agent 名>/g, "claude-code")
      .replace(/<agent>/g, "codex")
      .replace(/<绝对路径>/g, path.join(os.tmpdir(), "wemind-ws"))
      .replace(/<正文>/g, "你好");

  it("聊天指令的每条写法都能解析", () => {
    for (const spec of COMMAND_SPECS) {
      expect(spec.variants.length, `${spec.id} 没有列写法`).toBeGreaterThan(0);
      for (const variant of spec.variants) {
        const text = fill(variant);
        expect(parseChatCommand(text), `${spec.id}: ${text}`).not.toBeNull();
      }
    }
  });

  it("任务指令的每条写法都能解析", () => {
    for (const spec of TASK_COMMAND_SPECS) {
      expect(spec.variants.length, `${spec.id} 没有列写法`).toBeGreaterThan(0);
      for (const variant of spec.variants) {
        const text = fill(variant);
        expect(parseTaskCommand(text), `${spec.id}: ${text}`).not.toBeNull();
      }
    }
  });
});

/**
 * 正则里写死在字符串里的别名，必须同时出现在 variants 里。
 * 否则就是「代码认得、文档没写」——用户照着文档学，永远学不会那种写法。
 *
 * spec.match 是函数（正则写在函数体里），所以这里直接读源码文本找正则字面量：
 * 只要某个 spec 的 match 里出现 `|新别名`，而 variants 没列，这个测试就失败。
 */
function regexLiterals(src: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== "/") continue;
    const prev = src[i - 1] ?? "";
    // 前面紧挨标识符/右括号/引号的是除号或字符串里的斜杠，不是正则
    if (/[\w$)\]"'`]/.test(prev)) continue;
    if (src[i + 1] === "/" || src[i + 1] === "*") continue;
    let j = i + 1;
    let inClass = false;
    let body = "";
    let closed = false;
    for (; j < src.length; j++) {
      const c = src[j]!;
      if (c === "\n") break; // 正则都写在一行里，跨行说明扫错了
      if (c === "\\") {
        body += c + (src[j + 1] ?? "");
        j++;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        closed = true;
        break;
      }
      body += c;
    }
    if (!closed) continue;
    // 只认真正参与匹配的正则（`…/i.test(t)`、`…/i.exec(t)`），跳过注释与字符串里的斜杠
    if (!/^\s*[a-z]*\s*\.\s*(?:test|exec)\s*\(/i.test(src.slice(j + 1))) continue;
    out.push(body);
    i = j;
  }
  return out;
}

function literalRuns(src: string): string[] {
  const runs: string[] = [];
  let cur = "";
  let inClass = false;
  const flush = () => {
    if (cur) runs.push(cur);
    cur = "";
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      const next = src[++i] ?? "";
      if (/[A-Za-z]/.test(next)) flush();
      else if (inClass) flush();
      else cur += next;
      continue;
    }
    if (inClass) {
      if (ch === "]") {
        inClass = false;
        flush();
      } else {
        flush();
        runs.push(ch);
      }
      continue;
    }
    if (ch === "[") {
      flush();
      inClass = true;
      continue;
    }
    // `?:` / `?=` / `?!` 里的半角冒号不是写法的一部分，一并断开
    if ("(){}*+?.^$|:".includes(ch)) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  // 纯标点/空白（`:`、`：`、`/`）不算“写法”，跳过
  return runs.filter((run) => run.length > 0 && /[\p{L}\p{N}]/u.test(run));
}

describe("正则里的别名必须写进 variants", () => {
  const source = fs.readFileSync(new URL("./chat-command-specs.ts", import.meta.url), "utf8");
  const blocks = source.split(/\n(?= {4}id: ")/).slice(1);

  it("没有只存在于正则、文档里查不到的写法", () => {
    const missing: string[] = [];
    for (const block of blocks) {
      const id = /^ {4}id: "([^"]+)"/.exec(block)?.[1] ?? "(未知)";
      const variants = [
        ...(/variants: \[([\s\S]*?)\],/.exec(block)?.[1] ?? "").matchAll(/["'`]([^"'`]+)["'`]/g),
      ].map((m) => m[1]!.toLowerCase());
      const matchBody = block.slice(block.indexOf("match:"));
      for (const re of regexLiterals(matchBody)) {
        for (const run of literalRuns(re)) {
          if (!variants.some((v) => v.includes(run.toLowerCase()))) {
            missing.push(`${id}: 「${run}」`);
          }
        }
      }
    }
    expect(missing, "把下面这些写法补进 variants，或从正则里删掉").toEqual([]);
  });
});
