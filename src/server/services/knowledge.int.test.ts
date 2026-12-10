import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UIMessage } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatMode } from "@/lib/chat";
import { ChangeKind, ChangeScope, ProviderKind } from "@/lib/domain";
import { DocRole, RulesJobPhase } from "@/lib/knowledge";

// End to end with the mock LLM (scripts/mock-llm.mjs): documents in the
// knowledge base reach the Assistant's answers, and become proposed review
// rules that cite their passages.

const PORT = 4098;
const TIMEOUT_MS = 60_000;
const POLL_MS = 100;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prr-kb-int-"));
const repo = path.join(tmp, "repos", "shop");
let mock: ChildProcess;

const SPEC = `# Payments spec

## Refunds

Refunds above 500 EUR need a second approver.

## Logging

Card numbers must never be logged.

## Vision

We want happy customers.
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "refund.py"), "def refund(order, amount):\n    order.pay_back(amount)\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: repo });

  process.env.REPO_ROOT = path.join(tmp, "repos");
  process.env.DATA_DIR = path.join(tmp, "data");

  mock = spawn(process.execPath, ["scripts/mock-llm.mjs", String(PORT)], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    const up = await fetch(`http://localhost:${PORT}/v1/models`).then(() => true, () => false);
    if (up) {
      break;
    }

    await sleep(POLL_MS);
  }
}, TIMEOUT_MS);

afterAll(() => {
  mock?.kill();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Windows keeps the open SQLite file locked; the OS cleans temp later.
  }
});

describe("knowledge base", () => {
  it("answers from the documents and turns them into rules", async () => {
    const providers = await import("./providers");
    const settings = await import("./settings");
    const projects = await import("./projects");
    const kb = await import("./knowledge");
    const kbRules = await import("./knowledgeRules");
    const changes = await import("./ruleChanges");
    const rules = await import("./rules");
    const chat = await import("./chat");

    const providerId = providers.saveProvider({ name: "mock", kind: ProviderKind.Compatible, baseUrl: `http://localhost:${PORT}/v1`, apiKey: "" });
    const modelId = providers.saveModel({ providerId, name: "mock-reviewer", contextWindow: 32_000, maxConcurrency: 2, inputCost: null, outputCost: null, toolCalling: true, jsonSchema: true });
    settings.saveSettings({ ...settings.getSettings(), defaultModelId: modelId });
    const project = await projects.addProject(repo);
    const doc = await kb.addPasted(project.id, { title: "Payments spec", text: SPEC });

    // The Assistant gets the matching passage with the question and cites it.
    const thread = chat.startThread(project.id, "Who approves refunds?");
    const question: UIMessage = { id: "u1", role: "user", parts: [{ type: "text", text: "Who approves large refunds?" }] };
    const response = await chat.projectChatResponse(project.id, thread.id, [question], ChatMode.Implement);
    await response.text();
    await sleep(POLL_MS);
    const [asked, answer] = chat.loadThread(project.id, thread.id);
    const answerText = answer.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    const refunds = kb.documentDetail(project.id, doc.id).passages.find((p) => p.heading.endsWith("Refunds"))!;

    expect(answerText).toContain(`[K${refunds.id}]`);
    expect(asked.parts).toHaveLength(1);

    // A coding guide comes first in Implement mode's attached passages.
    const guide = await kb.addPasted(project.id, { title: "Coding conventions", text: "# Coding conventions\n\nRefund approvals are checked in a guard function." });
    const implement = chat.startThread(project.id, "Implement refunds");
    await (await chat.projectChatResponse(project.id, implement.id, [question], ChatMode.Implement)).text();
    await sleep(POLL_MS);
    const guided = chat.loadThread(project.id, implement.id)[1].parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
    const rule = kb.documentDetail(project.id, guide.id).passages[0];

    expect(guide.role).toBe(DocRole.Guide);
    expect(guided).toContain(`[K${rule.id}]`);
    kb.removeKnowledgeDoc(project.id, guide.id);

    // Rules: one per obligation, none for the vision statement.
    kbRules.startKnowledgeRules(project.id, null);
    while ([RulesJobPhase.Reading, RulesJobPhase.Consolidating].includes(kbRules.knowledgeRulesStatus(project.id).phase)) {
      await sleep(POLL_MS);
    }

    const status = kbRules.knowledgeRulesStatus(project.id);
    expect(status).toMatchObject({ phase: RulesJobPhase.Done, done: 1, total: 1, proposed: 2, error: null });

    const proposed = changes.listChanges(project.id);
    expect(proposed.map((c) => c.kind)).toEqual([ChangeKind.Add, ChangeKind.Add]);
    expect(proposed.flatMap((c) => c.sources.map((s) => s.heading)).sort()).toEqual(["Payments spec › Logging", "Payments spec › Refunds"]);
    expect(proposed.every((c) => c.categoryName === "Knowledge base")).toBe(true);

    // Accepted, a generated rule joins the project's rules.
    const logging = proposed.find((c) => c.description?.includes("Card numbers"))!;
    changes.acceptChange(logging.id, ChangeScope.Project);
    const added = rules.projectRules(project.id).flatMap((c) => c.rules).find((r) => r.description.includes("Card numbers"));
    expect(added?.severity).toBe("major");
  }, TIMEOUT_MS);
});
