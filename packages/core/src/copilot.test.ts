import { describe, expect, it } from "vitest";
import { getAvailableModels, getToneForModel } from "./copilot.js";

describe("GPT-5.6 and GPT-6 model routing", () => {
  it("maps the advertised model ID to the live-validated reasoning tone", () => {
    expect(getToneForModel("gpt-5.6-think-deeper")).toBe("Gpt_5_6_Reasoning");
    expect(getAvailableModels()).toContain("gpt-5.6-think-deeper");
  });

  it("maps GPT-5.6 quick and chat variants to Gpt_5_6_Chat", () => {
    expect(getToneForModel("gpt-5.6-quick")).toBe("Gpt_5_6_Chat");
    expect(getToneForModel("gpt-5.6-chat")).toBe("Gpt_5_6_Chat");
    expect(getToneForModel("5.6-chat")).toBe("Gpt_5_6_Chat");
    expect(getToneForModel("custom-5.6-quick")).toBe("Gpt_5_6_Chat");
  });

  it("maps GPT-5.6 reasoning variants to Gpt_5_6_Reasoning", () => {
    expect(getToneForModel("gpt-5.6")).toBe("Gpt_5_6_Reasoning");
    expect(getToneForModel("5.6")).toBe("Gpt_5_6_Reasoning");
    expect(getToneForModel("gpt-5.6-reasoning")).toBe("Gpt_5_6_Reasoning");
    expect(getToneForModel("gpt-5.6-think-deeper")).toBe("Gpt_5_6_Reasoning");
    expect(getToneForModel("custom-5.6-model")).toBe("Gpt_5_6_Reasoning");
  });

  it("maps the UI's GPT-6 entry to the live Gpt_6_Reasoning tone", () => {
    // Gpt_6_Astra served "GPT-6" until 2026-11; it is now hard-rejected while
    // Gpt_6_Reasoning is live (verified via contentOrigin DeepLeo).
    expect(getToneForModel("gpt-6")).toBe("Gpt_6_Reasoning");
  });

  it("keeps the historical Astra alias on the Astra tone", () => {
    expect(getToneForModel("gpt-6-astra")).toBe("Gpt_6_Astra");
    expect(getToneForModel("astra")).toBe("Gpt_6_Astra");
  });

  it("maps GPT-6.2 Sol variants to Gpt_62_Sol_Reasoning", () => {
    expect(getToneForModel("gpt-6.2-sol")).toBe("Gpt_62_Sol_Reasoning");
    expect(getToneForModel("gpt-6.2-sol-reasoning")).toBe("Gpt_62_Sol_Reasoning");
    expect(getToneForModel("gpt-62-sol")).toBe("Gpt_62_Sol_Reasoning");
    expect(getToneForModel("sol-6.2")).toBe("Gpt_62_Sol_Reasoning");
    // bare / unversioned "sol" and 6.1 must stay on the 6.1 tone
    expect(getToneForModel("sol")).toBe("Gpt_61_Sol_Reasoning");
    expect(getToneForModel("gpt-6.1-sol")).toBe("Gpt_61_Sol_Reasoning");
  });
});

describe("raw tone passthrough", () => {
  it("passes an arbitrary tone string through verbatim", () => {
    expect(getToneForModel("tone:Gpt_62_Sol_Reasoning")).toBe("Gpt_62_Sol_Reasoning");
    expect(getToneForModel("tone:Claude_Sonnet")).toBe("Claude_Sonnet");
  });

  it("preserves the case of the raw tone", () => {
    expect(getToneForModel("tone:Gpt_62_Sol_Reasoning")).toBe("Gpt_62_Sol_Reasoning");
    expect(getToneForModel("tone:gpt_62_sol_reasoning")).toBe("gpt_62_sol_reasoning");
    expect(getToneForModel("tone:Claude_Sonnet")).not.toBe("claude_sonnet");
  });

  it("still resolves normal model names through the existing mapping", () => {
    expect(getToneForModel("gpt-5.6")).toBe("Gpt_5_6_Reasoning");
    expect(getToneForModel("claude-sonnet-5")).toBe("Claude_Sonnet_5");
    expect(getToneForModel("m365-copilot")).toBe("magic");
  });

  it("falls back to the default tone when the prefix carries no tone", () => {
    expect(getToneForModel("tone:")).toBe(getToneForModel("m365-copilot"));
    expect(getToneForModel("tone:")).toBe("magic");
  });

  it("never advertises tone:-prefixed entries as models", () => {
    expect(getAvailableModels().filter((m) => m.startsWith("tone:"))).toEqual([]);
  });
});

describe("Claude model routing", () => {
  it("maps Claude Sonnet 5 variants to Claude_Sonnet_5", () => {
    expect(getToneForModel("claude-sonnet-5")).toBe("Claude_Sonnet_5");
    expect(getToneForModel("sonnet-5")).toBe("Claude_Sonnet_5");
    expect(getToneForModel("claude-5-sonnet")).toBe("Claude_Sonnet_5");
    expect(getToneForModel("custom-sonnet-5")).toBe("Claude_Sonnet_5");
  });

  it("maps Claude Sonnet 5.5 and default Claude variants to Claude_Sonnet", () => {
    expect(getToneForModel("claude-sonnet-5.5")).toBe("Claude_Sonnet");
    expect(getToneForModel("sonnet-5.5")).toBe("Claude_Sonnet");
    expect(getToneForModel("claude-5.5-sonnet")).toBe("Claude_Sonnet");
    expect(getToneForModel("claude-sonnet")).toBe("Claude_Sonnet");
    expect(getToneForModel("claude")).toBe("Claude_Sonnet");
    expect(getToneForModel("claude-3-7-sonnet")).toBe("Claude_Sonnet");
  });

  it("maps Claude Opus variants to Claude_Opus", () => {
    expect(getToneForModel("claude-opus-5.5")).toBe("Claude_Opus");
    expect(getToneForModel("opus-5.5")).toBe("Claude_Opus");
    expect(getToneForModel("claude-5.5-opus")).toBe("Claude_Opus");
    expect(getToneForModel("claude-opus")).toBe("Claude_Opus");
    expect(getToneForModel("opus")).toBe("Claude_Opus");
  });

  it("includes all newly supported models in getAvailableModels()", () => {
    const available = getAvailableModels();
    expect(available).toContain("gpt-5.6-quick");
    expect(available).toContain("gpt-5.6-chat");
    expect(available).toContain("gpt-5.6");
    expect(available).toContain("gpt-5.6-think-deeper");
    expect(available).toContain("gpt-5.6-reasoning");
    expect(available).toContain("5.6");

    expect(available).toContain("claude-sonnet-5");
    expect(available).toContain("claude-5-sonnet");
    expect(available).toContain("sonnet-5");

    expect(available).toContain("claude-sonnet-5.5");
    expect(available).toContain("claude-5.5-sonnet");
    expect(available).toContain("sonnet-5.5");

    expect(available).toContain("claude-opus-5.5");
    expect(available).toContain("claude-5.5-opus");
    expect(available).toContain("opus-5.5");

    expect(available).toContain("gpt-6.2-sol");
    expect(available).toContain("gpt-62-sol");
  });
});
