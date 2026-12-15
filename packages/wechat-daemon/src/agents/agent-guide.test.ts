import { describe, expect, it } from "vitest";

import { agentGuideJson, agentGuideMessage, agentGuideText } from "./agent-guide.js";

describe("agent guide", () => {
  it("命令前缀跟随实际调用方式，不写死 wemind", () => {
    const cli = "node D:/repo/packages/wechat-daemon/dist/cli.js";
    const text = agentGuideText(cli);
    expect(text).toContain(`${cli} agent spec --json`);
    expect(text).toContain(`${cli} agent verify <name>`);
    expect(text).not.toMatch(/(^|[\s`])wemind agent /m);
  });

  it("覆盖从探测到验证的完整顺序，并写清默认不切换", () => {
    const text = agentGuideText();
    for (const needle of [
      "agent probe",
      "agent check <name|文件.json> --schema",
      "真实握手：起进程",
      "agent verify <name>",
      "sessionMode",
      "daemon.log",
      "不要替用户自动切换",
    ])
      expect(text, needle).toContain(needle);
  });

  it("一句话模板可用，且带当前命令前缀", () => {
    const cli = '"C:/Program Files/WeMind/cli.js"';
    expect(agentGuideMessage(cli)).toContain(`${cli} agent guide`);
    expect(agentGuideText(cli)).toContain(agentGuideMessage(cli));
  });

  it("--json 与文本给同样的命令集", () => {
    const cli = "node /repo/cli.js";
    const data = agentGuideJson(cli) as {
      cli: string;
      commands: Record<string, string>;
      steps: Array<{ id: number }>;
    };
    expect(data.cli).toBe(cli);
    expect(Object.values(data.commands).every((c) => c.startsWith(cli))).toBe(true);
    expect(data.steps.map((s) => s.id)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(data.commands.verifySwitch).toBe(`${cli} agent verify <name> --switch`);
  });
});
