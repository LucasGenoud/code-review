import { expect, it } from "vitest";
import { ChatMode } from "@/lib/chat";
import { chatInstructions, MODE_STEPS } from "./chatPrompts";

const base = { project: { name: "shop", description: "" }, context: "", memory: "", repoMap: "src/", languages: [], tools: true };

it("lists knowledge base documents with how to use them", () => {
  const text = chatInstructions({ ...base, mode: ChatMode.Ask, knowledge: "- #3 Payments spec (pdf, 12 passages): Refunds" });

  expect(text).toContain("## Knowledge base");
  expect(text).toContain("- #3 Payments spec (pdf, 12 passages): Refunds");
  expect(text).toContain("**Spec vs code**");
});

it("leaves the knowledge section out without documents or tools", () => {
  expect(chatInstructions({ ...base, mode: ChatMode.Ask, knowledge: "" })).not.toContain("## Knowledge base");
  expect(chatInstructions({ ...base, mode: ChatMode.Ask, knowledge: "- #1 Spec", tools: false })).not.toContain("## Knowledge base");
});

it("asks Implement mode for code checked against each requirement", () => {
  const text = chatInstructions({ ...base, mode: ChatMode.Implement, knowledge: "" });

  expect(text).toContain("## Task: implement a change");
  expect(text).toContain("**Requirement check**");
  expect(MODE_STEPS[ChatMode.Implement]).toBeGreaterThan(MODE_STEPS[ChatMode.Ask]);
});
