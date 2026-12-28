/**
 * 与控制 MCP 无关账号的工具：帮助、agent 定义查询/校验。
 * daemon 的控制 MCP 与 hub（多账号路由）共用同一份实现，hub 在没有任何账号时也能本地执行它们。
 */
import fs from "node:fs";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  builtinDefinitionNames,
  findAgentDefinition,
  findAgentDefinitionSource,
  findBrokenAgentDefinition,
  getAgentRegistry,
} from "../../agents/agent-registry.js";
import { presetAvailable } from "../../agents/brain-agents.js";
import { agentsDir } from "../../agents/agent-paths.js";
import {
  formatAgentDefinitionProblems,
  validateAgentDefinition,
} from "../../agents/agent-definition.js";
import { agentGuideJson, agentGuideText } from "../../agents/agent-guide.js";
import { agentSpecJson, agentSpecMarkdown } from "../../agents/agent-spec.js";
import { cliCommand } from "../../cli/cli-invocation.js";
import { CONTROL_MCP_GUIDE } from "./instructions.js";

export const ACCOUNT_FREE_TOOL_NAMES = [
  "wemind_help",
  "wemind_agent_guide",
  "wemind_agent_spec",
  "wemind_agent_list",
  "wemind_agent_check",
] as const;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function structuredResult(text: string, data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      schemaVersion: 1,
      ok: !isError,
      ...(isError ? { error: data } : { data }),
    },
    ...(isError ? { isError: true } : {}),
  };
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function registerAccountFreeTools(
  server: McpServer,
  opts: { helpText?: string } = {},
): void {
  server.registerTool(
    "wemind_help",
    {
      title: "WeMind control MCP help",
      description:
        "Show how to use and configure this WeMind control MCP server: prerequisites, tool list, delegation workflow, and client configuration.",
      inputSchema: z.object({}),
    },
    async () => textResult(opts.helpText ?? CONTROL_MCP_GUIDE),
  );

  server.registerTool(
    "wemind_agent_guide",
    {
      title: "WeMind agent onboarding guide",
      description:
        "Read the local guide for wiring an ACP agent into WeMind: field contract, probe, validate, install and verify commands, with this machine's command prefix. Use it first when the user asks to connect an agent.",
      inputSchema: z.object({
        format: z
          .enum(["text", "json"])
          .optional()
          .describe("json returns the same guide structured."),
      }),
    },
    async ({ format }) => {
      const cli = cliCommand();
      if (format === "json") {
        const data = agentGuideJson(cli);
        return structuredResult(jsonText(data), data);
      }
      return textResult(agentGuideText(cli));
    },
  );

  server.registerTool(
    "wemind_agent_spec",
    {
      title: "WeMind agent definition spec",
      description:
        "Read the agent definition field contract (the same source `agent spec` prints): every field, constraints, adapter hooks and commands. Unknown fields are rejected, so read this before writing a definition.",
      inputSchema: z.object({
        format: z
          .enum(["markdown", "json"])
          .optional()
          .describe("json returns the spec plus JSON Schema."),
      }),
    },
    async ({ format }) => {
      const cli = cliCommand();
      if (format === "json") {
        const data = agentSpecJson(cli);
        return structuredResult(jsonText(data), data);
      }
      return textResult(agentSpecMarkdown(cli));
    },
  );

  server.registerTool(
    "wemind_agent_list",
    {
      title: "List WeMind agents",
      description:
        "List agent definitions on this machine: builtin, local or package source, availability, and the last probe record. Use it to discover existing names before adding a definition.",
      inputSchema: z.object({}),
    },
    async () => {
      const dir = agentsDir();
      const registry = getAgentRegistry();
      const builtin = builtinDefinitionNames();
      const names = [
        ...builtin,
        ...Object.keys(registry.definitions)
          .filter((n) => !builtin.includes(n))
          .sort(),
        ...Object.keys(registry.broken).filter((n) => !builtin.includes(n)),
      ];
      const agents = names.map((name) => {
        const source = findAgentDefinitionSource(name);
        const broken = findBrokenAgentDefinition(name);
        const def = findAgentDefinition(name);
        const kind = !source || source.kind === "builtin" ? "builtin" : source.kind;
        return {
          name,
          source: kind,
          file: kind === "builtin" ? null : (source?.file ?? null),
          available: broken ? false : presetAvailable(name),
          broken: broken ? formatAgentDefinitionProblems(broken.problems) : [],
          probe: def?.probe ?? null,
        };
      });
      const lines = [`定义目录：${dir}${fs.existsSync(dir) ? "" : "（不存在）"}`, ""];
      for (const a of agents) {
        const tag = a.source === "package" ? "数据包" : a.source === "local" ? "本机" : "内置";
        const probeText = a.probe
          ? `${a.probe.at}${a.probe.agentVersion ? `（agent ${a.probe.agentVersion}）` : ""}`
          : "（未探测）";
        lines.push(
          `${a.name}  ${tag}  ${a.available ? "✅" : "❌"}  ${probeText}${a.broken.length ? `  损坏：${a.broken[0]}` : ""}`,
        );
      }
      lines.push("", `接入步骤：${cliCommand()} agent guide`);
      const data = { definition_dir: dir, agents };
      return structuredResult(`${lines.join("\n")}\n\n${jsonText(data)}`, data);
    },
  );

  server.registerTool(
    "wemind_agent_check",
    {
      title: "Validate an agent definition (no spawn)",
      description:
        "Validate one agent definition against the schema without starting the agent process: unknown fields, types, versions and cross-field requirements are all reported at once. Only checks the file — a real handshake still needs `agent check <name>` in a shell.",
      inputSchema: z.object({
        target: z
          .string()
          .min(1)
          .describe("Agent name (installed definition) or a path to a .json definition file."),
      }),
    },
    async ({ target }) => {
      const looksLikeFile =
        /\.json$/i.test(target) || target.includes("/") || target.includes("\\");
      let file: string | null = null;
      if (looksLikeFile) file = path.resolve(target);
      else {
        const broken = findBrokenAgentDefinition(target);
        if (broken) {
          const data = {
            ok: false,
            target,
            file: broken.file,
            problems: formatAgentDefinitionProblems(broken.problems),
          };
          return structuredResult(jsonText(data), data, true);
        }
        file = findAgentDefinitionSource(target)?.file ?? null;
        if (!file) {
          const data = {
            ok: false,
            target,
            code: "agent_not_found",
            message: `没有名为 ${target} 的定义。`,
          };
          return structuredResult(jsonText(data), data, true);
        }
      }
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        const data = { ok: false, target, file, problems: [`读取/解析失败：${String(e)}`] };
        return structuredResult(jsonText(data), data, true);
      }
      const result = validateAgentDefinition(raw);
      const problems = result.ok ? [] : formatAgentDefinitionProblems(result.problems);
      const data = { ok: result.ok, target, file, problems };
      return structuredResult(jsonText(data), data, !result.ok);
    },
  );
}
