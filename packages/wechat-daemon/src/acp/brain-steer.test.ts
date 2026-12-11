import { describe, it, expect } from "vitest";

import { steerBrain, steerOutcomeOf, steeringCapableOf, stopActiveTurn } from "./acp-brain.js";

describe("steeringCapableOf", () => {
  it("agent 在 initialize 里自报 supported=true 才算支持", () => {
    expect(steeringCapableOf({ _meta: { steering: { supported: true } } })).toBe(true);
  });

  it("没报 / false / 非布尔值 → 不支持（绝不试探性发送）", () => {
    expect(steeringCapableOf(undefined)).toBe(false);
    expect(steeringCapableOf({})).toBe(false);
    expect(steeringCapableOf({ _meta: {} })).toBe(false);
    expect(steeringCapableOf({ _meta: { steering: { supported: false } } })).toBe(false);
    expect(steeringCapableOf({ _meta: { steering: { supported: "yes" } } })).toBe(false);
  });
});

describe("steerOutcomeOf", () => {
  it("只认 injected / promptRequired，其余（含 agent 自己起新回合）都算 failed", () => {
    expect(steerOutcomeOf({ outcome: "injected" })).toBe("injected");
    expect(steerOutcomeOf({ outcome: "promptRequired" })).toBe("promptRequired");
    expect(steerOutcomeOf({ outcome: "startedNewTurn" })).toBe("failed");
    expect(steerOutcomeOf({})).toBe("failed");
    expect(steerOutcomeOf(null)).toBe("failed");
  });
});

describe("steerBrain", () => {
  it("还没握手（能力未知）→ unsupported，调用方照旧入队", async () => {
    await expect(steerBrain("user-1", "顺便把 README 也改掉")).resolves.toBe("unsupported");
  });
});

describe("stopActiveTurn", () => {
  it("没有回合在跑 → idle（不报错、不误 abort）", () => {
    expect(stopActiveTurn("user-1")).toBe("idle");
  });
});
