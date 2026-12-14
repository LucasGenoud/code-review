import { expect, it } from "vitest";
import { ChatMode } from "@/lib/chat";
import { chatInstructions, MODE_STEPS } from "./chatPrompts";

const base = { project: { name: "shop", description: "" }, context: "", memory: "", guides: "", repoMap: "src/", languages: [], tools: true, maxAgents: 4 };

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

it("makes code-writing modes follow the coding guides", () => {
  const text = chatInstructions({ ...base, mode: ChatMode.Implement, knowledge: "- #2 Style (markdown, 4 passages, coding guide)", guides: "- #2 Style (markdown, 4 passages, coding guide)" });

  expect(text).toContain("## Coding guides");
  expect(text).toContain("**Guides applied**");
});

it("answers Docs mode from the documents", () => {
  const text = chatInstructions({ ...base, mode: ChatMode.Docs, knowledge: "- #1 Spec" });

  expect(text).toContain("## Task: answer from the knowledge base");
  expect(text).not.toContain("## Coding guides");
});

it("offers sub-agents and shared memory only with a limit above 0", () => {
  const text = chatInstructions({ ...base, mode: ChatMode.Ask, knowledge: "" });

  expect(text).toContain("## Sub-agents and shared memory");
  expect(text).toContain("at most 4 explorers");
  expect(chatInstructions({ ...base, mode: ChatMode.Ask, knowledge: "", maxAgents: 0 })).not.toContain("explore");
});
