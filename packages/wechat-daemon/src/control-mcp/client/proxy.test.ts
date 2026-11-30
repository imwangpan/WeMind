import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import { CONTROL_MCP_GUIDE } from "../shared/instructions.js";
import { startProxy } from "./proxy.js";

describe("control-mcp stdio proxy", () => {
  it("启动时不连 daemon，并把 instructions 交给 MCP 客户端", async () => {
    let loads = 0;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const proxy = await startProxy(() => {
      loads += 1;
      throw new Error("daemon down");
    }, serverTransport);
    const client = new Client(
      { name: "control-mcp-proxy-test", version: "0.0.0-test" },
      { capabilities: {} },
    );
    try {
      await client.connect(clientTransport);
      expect(loads).toBe(0);
      expect(client.getInstructions()).toBe(CONTROL_MCP_GUIDE);
    } finally {
      await client.close();
      await proxy.close();
    }
  });

  it("daemon 没起时，首次 tools/list 返回可操作错误", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const proxy = await startProxy(() => {
      throw new Error('daemon 没有在运行；先运行 "wemind start"');
    }, serverTransport);
    const client = new Client(
      { name: "control-mcp-proxy-test", version: "0.0.0-test" },
      { capabilities: {} },
    );
    try {
      await client.connect(clientTransport);
      await expect(client.listTools()).rejects.toThrow(/wemind start/);
    } finally {
      await client.close();
      await proxy.close();
    }
  });
});
